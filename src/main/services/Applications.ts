import axios, { AxiosRequestConfig } from 'axios';
import config from 'config';

import { Logger } from '../modules/logging';
import { dataStore } from '../modules/store';

import { CatalogueApi } from './ApiCatalogue';
import { authHeaders } from './BackendAuth';
import { SignedInUser } from './SignIn';
import { FieldError } from './answers';

/** Which subscriptions belong to an application, and whether its role is granted, are not held by the backend yet. */

const logger = Logger.getLogger('applications');

export const ACCESS_ATTEMPTS = 8;
export const ACCESS_RETRY_SECONDS = 15;

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ]{6,48}[A-Za-z0-9]$/;

export interface ApiSubscription {
  shortCode: string;
  apiTitle: string;
  publisherId: string;
  subscriptionName: string;
  subscribedAt: string;
}

export interface Application {
  id: string;
  clientId: string;
  /** The Entra tenant it is registered in, for its token endpoint. Empty from a backend that sends none. */
  tenantId: string;
  name: string;
  secretHint: string;
  secretExpiresAt: string;
  createdAt: string;
  apis: ApiSubscription[];
  accessGranted: boolean;
}

export interface ApplicationDraft {
  name?: string;
  apis?: string[];
}

export interface Owner {
  oid: string;
  userReference: string;
  /** The ID token this session signed in with, for the API to verify the caller itself. */
  token?: string;
}

/** Sessions started before the backend returned userReference carry only the id it is formatted from. */
export function ownerOf(user: SignedInUser, token?: string): Owner {
  return {
    oid: user.oid ?? '',
    userReference: user.userReference ?? `user${String(user.id).padStart(3, '0')}`,
    token,
  };
}

export class BackendError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
  }

  get signInAgain(): boolean {
    return this.status === 404 && /sign in again/i.test(this.message);
  }
}

interface BackendApplication {
  clientId: string;
  tenantId?: string;
  name: string;
  secretHint?: string;
  secretExpiresAt?: string;
  createdAt?: string;
  clientSecret?: string;
}

interface BackendSubscription {
  title: string;
  productId: string;
  subscriptionName: string;
  subscriptionKey?: string;
}

interface Links {
  apis: ApiSubscription[];
  accessGranted: boolean;
}

const linksKey = (clientId: string) => `application:${clientId}`;

export function maskSecret(hint: string): string {
  return `${hint}****`;
}

export function maxApplicationsPerUser(configured: unknown = config.get('applications.maxPerUser')): number {
  const max = Number(configured);
  if (!Number.isInteger(max) || max < 1) {
    throw new Error(`applications.maxPerUser must be a whole number of at least 1, not ${max}`);
  }
  return max;
}

export function atLimitMessage(max: number): string {
  return `You can have up to ${max} ${max === 1 ? 'application' : 'applications'}. Delete an application you no longer need before you add another.`;
}

export function limitReached(held: number): string | undefined {
  const max = maxApplicationsPerUser();
  return held >= max ? atLimitMessage(max) : undefined;
}

export async function listApplications(owner: Owner): Promise<Application[]> {
  const found = await callBackend<BackendApplication[]>(owner, { method: 'GET', url: '/applications' });
  return Promise.all(found.map(withLinks));
}

export async function getApplication(owner: Owner, clientId: string): Promise<Application | undefined> {
  try {
    return await withLinks(
      await callBackend<BackendApplication>(owner, {
        method: 'GET',
        url: `/applications/${encodeURIComponent(clientId)}`,
      })
    );
  } catch (error) {
    if (error instanceof BackendError && error.status === 404 && !error.signInAgain) {
      return undefined;
    }
    throw error;
  }
}

export function validateName(name: string | undefined): FieldError[] {
  const value = (name ?? '').trim();
  if (!value) {
    return [{ name: 'name', text: 'Enter an application name' }];
  }
  if (!NAME_PATTERN.test(value)) {
    return [{ name: 'name', text: 'Application name must be 8 to 50 letters, numbers or spaces' }];
  }
  return [];
}

export function validateApis(selected: string[], catalogue: CatalogueApi[]): FieldError[] {
  if (!selected.length || !selected.every(code => catalogue.some(api => api.shortCode === code))) {
    return [{ name: 'apis', text: 'Select at least one API' }];
  }
  return [];
}

export interface IssuedKey {
  shortCode: string;
  apiTitle: string;
  publisherId: string;
  subscriptionKey: string;
}

export interface CreatedApplication {
  application: Application;
  clientSecret: string;
  keys: IssuedKey[];
  failedApis: string[];
}

export async function createApplication(
  owner: Owner,
  draft: Required<ApplicationDraft>,
  catalogue: CatalogueApi[]
): Promise<CreatedApplication> {
  const created = await callBackend<BackendApplication>(
    owner,
    { method: 'POST', url: '/applications', data: { name: draft.name.trim() } },
    30000
  );

  const keys: IssuedKey[] = [];
  const failedApis: string[] = [];
  const apis: ApiSubscription[] = [];
  for (const shortCode of draft.apis) {
    try {
      const { subscription, key } = await subscribe(owner, created.clientId, shortCode, catalogue);
      apis.push(subscription);
      keys.push({
        shortCode,
        apiTitle: subscription.apiTitle,
        publisherId: subscription.publisherId,
        subscriptionKey: key,
      });
    } catch (error) {
      logger.error(`Could not subscribe ${created.clientId} to ${shortCode}: ${(error as Error).message}`);
      failedApis.push(titleOf(shortCode, catalogue));
    }
  }

  await saveLinks(created.clientId, { apis, accessGranted: false });
  return {
    application: toApplication(created, { apis, accessGranted: false }),
    clientSecret: created.clientSecret ?? '',
    keys,
    failedApis,
  };
}

export type AccessResult = { state: 'granted' } | { state: 'pending' } | { state: 'failed'; message: string };

const RETRYABLE = [404, 502];

/**
 * One attempt. A service principal seconds old is not assignable yet: the backend answers 404
 * while it looks for the principal and 502 once Graph refuses the assignment, and both come
 * good on their own. 500 does not - it means a permission is missing.
 */
export async function grantAccess(owner: Owner, application: Application): Promise<AccessResult> {
  if (application.accessGranted) {
    return { state: 'granted' };
  }
  try {
    for (const { shortCode } of application.apis) {
      await grantRole(owner, application.clientId, shortCode);
    }
  } catch (error) {
    if (error instanceof BackendError && RETRYABLE.includes(error.status as number) && !error.signInAgain) {
      return { state: 'pending' };
    }
    if (error instanceof BackendError && error.status !== undefined && !error.signInAgain) {
      return { state: 'failed', message: error.message };
    }
    throw error;
  }
  await saveLinks(application.clientId, { apis: application.apis, accessGranted: true });
  return { state: 'granted' };
}

export interface ApiChanges {
  added: string[];
  removed: string[];
  failed: string[];
}

export async function setApis(
  owner: Owner,
  application: Application,
  selected: string[],
  catalogue: CatalogueApi[]
): Promise<ApiChanges> {
  const current = application.apis.map(api => api.shortCode);
  const changes: ApiChanges = { added: [], removed: [], failed: [] };
  let apis = [...application.apis];

  for (const subscription of application.apis.filter(api => !selected.includes(api.shortCode))) {
    try {
      await revoke(owner, subscription.subscriptionName);
      if (application.accessGranted) {
        await revokeRole(owner, application.clientId, subscription.shortCode); // NOSONAR given the replication pains with Entra, leave this sequential
      }
      apis = apis.filter(api => api !== subscription);
      changes.removed.push(subscription.shortCode);
    } catch (error) {
      logger.error(`Could not remove ${subscription.shortCode}: ${(error as Error).message}`);
      changes.failed.push(subscription.apiTitle);
    }
  }
  for (const shortCode of selected.filter(code => !current.includes(code))) {
    try {
      apis.push((await subscribe(owner, application.clientId, shortCode, catalogue)).subscription);
      // An application still waiting on Set up gets every role at once when it is pressed.
      if (application.accessGranted) {
        await grantRole(owner, application.clientId, shortCode); // NOSONAR given the replication pains with Entra, leave this sequential
      }
      changes.added.push(shortCode);
    } catch (error) {
      logger.error(`Could not add ${shortCode} to ${application.clientId}: ${(error as Error).message}`);
      changes.failed.push(titleOf(shortCode, catalogue));
    }
  }

  await saveLinks(application.clientId, { apis, accessGranted: application.accessGranted });
  return changes;
}

export async function subscriptionKey(owner: Owner, subscription: ApiSubscription): Promise<string> {
  const values = await callBackend<{ primaryKey?: string }>(owner, {
    method: 'GET',
    url: `/apim/subscription-keys/${encodeURIComponent(subscription.subscriptionName)}/values`,
  });
  return values.primaryKey ?? '';
}

export interface RegeneratedSecret {
  clientSecret: string;
  secretExpiresAt: string;
}

export async function regenerateSecret(owner: Owner, application: Application): Promise<RegeneratedSecret> {
  const regenerated = await callBackend<Partial<RegeneratedSecret>>(
    owner,
    { method: 'POST', url: `/applications/${encodeURIComponent(application.clientId)}/secret` },
    30000
  );
  return { clientSecret: regenerated.clientSecret ?? '', secretExpiresAt: regenerated.secretExpiresAt ?? '' };
}

/** Removing the keys and the Entra registration can take longer than other calls. */
const DELETE_TIMEOUT_MS = 30000;

/**
 * Its subscriptions first: once the registration has gone nothing would lead back to them.
 * An application that is already gone counts as deleted, so a repeated request ends the same way.
 */
export async function deleteApplication(owner: Owner, application: Application): Promise<void> {
  for (const subscription of application.apis) {
    await revoke(owner, subscription.subscriptionName);
  }
  await ignoringNotFound(() =>
    callBackend(
      owner,
      { method: 'DELETE', url: `/applications/${encodeURIComponent(application.clientId)}` },
      DELETE_TIMEOUT_MS
    )
  );
  await dataStore().delete(linksKey(application.clientId));
}

async function subscribe(
  owner: Owner,
  clientId: string,
  shortCode: string,
  catalogue: CatalogueApi[]
): Promise<{ subscription: ApiSubscription; key: string }> {
  const created = await callBackend<BackendSubscription>(owner, {
    method: 'POST',
    url: '/apim/subscription-keys',
    data: { clientId, shortCode },
  });
  return {
    subscription: {
      shortCode,
      apiTitle: created.title || titleOf(shortCode, catalogue),
      publisherId: created.productId,
      subscriptionName: created.subscriptionName,
      subscribedAt: new Date().toISOString(),
    },
    key: created.subscriptionKey ?? '',
  };
}

async function grantRole(owner: Owner, clientId: string, shortCode: string): Promise<void> {
  await callBackend(owner, {
    method: 'POST',
    url: `/applications/${encodeURIComponent(clientId)}/roles`,
    data: { shortCode },
  });
}

async function revokeRole(owner: Owner, clientId: string, shortCode: string): Promise<void> {
  await callBackend(owner, {
    method: 'DELETE',
    url: `/applications/${encodeURIComponent(clientId)}/roles/${encodeURIComponent(shortCode)}`,
  });
}

async function revoke(owner: Owner, subscriptionName: string): Promise<void> {
  await ignoringNotFound(() =>
    callBackend(owner, {
      method: 'DELETE',
      url: `/apim/subscription-keys/${encodeURIComponent(subscriptionName)}`,
    })
  );
}

async function ignoringNotFound(call: () => Promise<unknown>): Promise<void> {
  try {
    await call();
  } catch (error) {
    if (!(error instanceof BackendError && error.status === 404)) {
      throw error;
    }
  }
}

export async function callBackend<T = unknown>(owner: Owner, request: AxiosRequestConfig, timeout = 10000): Promise<T> {
  const baseURL = process.env.API_URL || config.get<string>('backend.url');
  try {
    const response = await axios.request<T>({
      ...request,
      baseURL,
      timeout,
      headers: authHeaders(owner.token),
    });
    return response.data;
  } catch (error) {
    const response = (error as { response?: { status?: number; data?: { error?: string } } }).response;
    if (response?.status) {
      throw new BackendError(response.data?.error || `The backend answered ${response.status}`, response.status);
    }
    throw new BackendError(`Could not reach the backend: ${(error as Error).message}`);
  }
}

async function withLinks(found: BackendApplication): Promise<Application> {
  const links = (await dataStore().get<Links>(linksKey(found.clientId))) ?? { apis: [], accessGranted: false };
  return toApplication(found, links);
}

function toApplication(found: BackendApplication, links: Links): Application {
  return {
    id: found.clientId,
    clientId: found.clientId,
    tenantId: found.tenantId ?? '',
    name: found.name,
    secretHint: found.secretHint ?? '',
    secretExpiresAt: found.secretExpiresAt ?? '',
    createdAt: found.createdAt ?? '',
    apis: links.apis,
    accessGranted: links.accessGranted,
  };
}

async function saveLinks(clientId: string, links: Links): Promise<void> {
  await dataStore().set(linksKey(clientId), links);
}

function titleOf(shortCode: string, catalogue: CatalogueApi[]): string {
  return catalogue.find(api => api.shortCode === shortCode)?.title ?? shortCode;
}
