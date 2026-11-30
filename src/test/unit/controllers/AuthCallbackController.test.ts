import AuthCallbackController from '../../../main/controllers/AuthCallbackController';
import { MemoryStore, useDataStore } from '../../../main/modules/store';
import { AMP_ADMIN } from '../../../main/services/AdminRole';
import { newPkce } from '../../../main/services/Entra';
import { recordSignInFailure, recordSignInSuccess } from '../../../main/services/SecurityEvents';
import { ADA, StubEntra, codeFor, startStubEntra } from '../../stubs/entra';
import { anonymous } from '../helpers/consumer';
import { mockResponse } from '../mocks/mockResponse';

jest.mock('../../../main/services/SecurityEvents', () => ({
  recordSignInFailure: jest.fn(),
  recordSignInSuccess: jest.fn(),
}));

const PKCE = newPkce();
const STARTED = { state: 'the-state', nonce: 'the-nonce', codeVerifier: PKCE.verifier };
const CODE = codeFor(ADA, STARTED.nonce, PKCE.challenge);

let entra: StubEntra;

beforeAll(async () => {
  entra = await startStubEntra();
});

afterAll(() => entra.close());

/** Back from Entra, in a browser whose session started this sign in. */
const backFromEntra = (query: Record<string, string>, session: Record<string, unknown> = { entraSignIn: STARTED }) =>
  anonymous({ query, session });

const callback = async (req = backFromEntra({ code: CODE, state: STARTED.state })) => {
  const res = mockResponse();
  await new AuthCallbackController().get(req, res);
  return { req, res };
};

describe('AuthCallbackController', () => {
  beforeEach(() => {
    useDataStore(new MemoryStore());
    jest.mocked(recordSignInFailure).mockClear();
    jest.mocked(recordSignInSuccess).mockClear();
  });
  afterEach(() => entra.reset());

  test('a_first_sign_in_should_start_a_session_as_the_entra_user_and_go_to_the_account', async () => {
    const { req, res } = await callback();

    expect(res.redirected).toBe('/account');
    expect(recordSignInFailure).not.toHaveBeenCalled();
    expect(recordSignInSuccess).toHaveBeenCalledWith('consumer');
    expect(req.session.user).toEqual({
      id: entra.savedUsers.get(ADA.oid)?.id,
      userReference: `user${String(entra.savedUsers.get(ADA.oid)?.id).padStart(3, '0')}`,
      local: true,
      oid: ADA.oid,
      email: 'ada@example.com',
      name: 'Ada Lovelace',
    });
  });

  test('an_admin_should_be_signed_in_as_an_admin', async () => {
    entra.admins.add(ADA.oid);
    const { req } = await callback();

    expect(req.session.user?.roles).toEqual([AMP_ADMIN]);
    expect(recordSignInSuccess).toHaveBeenCalledWith('admin');
    expect(req.session.idToken).toBeDefined();
  });

  test('an_ordinary_user_should_hold_a_token_and_no_roles', async () => {
    const { req } = await callback();

    expect(req.session.user?.roles).toBeUndefined();
    expect(req.session.idToken).toBeDefined();
  });

  test('a_returning_user_should_keep_their_account_and_take_entras_latest_name', async () => {
    const first = await callback();
    const renamed = codeFor({ ...ADA, name: 'Ada King' }, STARTED.nonce, PKCE.challenge);

    const { req, res } = await callback(backFromEntra({ code: renamed, state: STARTED.state }));

    expect(res.redirected).toBe('/account');
    expect(req.session.user).toMatchObject({
      id: first.req.session.user?.id,
      userReference: first.req.session.user?.userReference,
      oid: ADA.oid,
      name: 'Ada King',
    });
    expect(entra.savedUsers.get(ADA.oid)).toMatchObject({ id: first.req.session.user?.id, name: 'Ada King' });
  });

  test('a_sign_in_asked_for_by_another_page_should_still_go_to_the_account', async () => {
    const { res } = await callback(
      backFromEntra(
        { code: CODE, state: STARTED.state },
        { entraSignIn: STARTED, returnTo: '/account/applications/new' }
      )
    );

    expect(res.redirected).toBe('/account');
  });

  test('the_user_should_be_saved_in_the_backend_with_the_tokens_email_and_names', async () => {
    await callback();

    expect(entra.savedUsers.get(ADA.oid)).toMatchObject({
      email: 'ada@example.com',
      name: 'Ada Lovelace',
    });
  });

  test('a_backend_that_cannot_save_the_user_should_leave_nobody_signed_in', async () => {
    entra.failUserSaves(409);

    const { req, res } = await callback();

    expect(res.statusCode).toBe(503);
    expect(res.data?.problem).toBe('unavailable');
    expect(req.session.user).toBeUndefined();
    expect(recordSignInFailure).toHaveBeenCalledWith('user_not_saved');
    expect(recordSignInSuccess).not.toHaveBeenCalled();
  });

  test('a_code_brought_back_to_a_session_with_another_verifier_should_not_sign_anyone_in', async () => {
    const { req, res } = await callback(
      backFromEntra(
        { code: CODE, state: STARTED.state },
        { entraSignIn: { ...STARTED, codeVerifier: newPkce().verifier } }
      )
    );

    expect(res.statusCode).toBe(502);
    expect(req.session.user).toBeUndefined();
  });

  test('the_sign_in_should_be_used_up_so_the_same_callback_cannot_be_replayed', async () => {
    const { req } = await callback();

    expect(req.session.entraSignIn).toBeUndefined();
  });

  test('cancelling_on_entra_should_say_so_without_signing_in', async () => {
    const { req, res } = await callback(backFromEntra({ error: 'access_denied', error_description: 'cancelled' }));

    expect(res.statusCode).toBe(400);
    expect(res.view).toBe('sign-in');
    expect(res.data?.problem).toBe('cancelled');
    expect(req.session.user).toBeUndefined();
    expect(recordSignInFailure).toHaveBeenCalledWith('cancelled');
  });

  test.each([
    ['a_state_that_does_not_match', { code: 'x', state: 'forged' }, { entraSignIn: STARTED }],
    ['no_sign_in_started_in_this_browser', { code: 'x', state: STARTED.state }, {}],
    ['no_state_at_all', { code: 'x' }, { entraSignIn: STARTED }],
    ['no_code', { state: STARTED.state }, { entraSignIn: STARTED }],
  ])('%s_should_be_refused_as_expired', async (_name, query, session) => {
    const { req, res } = await callback(backFromEntra(query as Record<string, string>, session));

    expect(res.statusCode).toBe(400);
    expect(res.data?.problem).toBe('expired');
    expect(req.session.user).toBeUndefined();
    expect(recordSignInFailure).toHaveBeenCalledWith('state_mismatch');
  });

  test('entra_failing_to_swap_the_code_should_be_reported_as_an_outage', async () => {
    entra.failTokenRequests(503);

    const { req, res } = await callback();

    expect(res.statusCode).toBe(502);
    expect(res.data?.problem).toBe('unavailable');
    expect(req.session.user).toBeUndefined();
    expect(recordSignInFailure).toHaveBeenCalledWith('token_exchange_failed');
  });

  test('a_token_that_cannot_be_trusted_should_not_sign_anyone_in', async () => {
    entra.answerTokenRequestsWith(claims => entra.idToken(claims, 'from-another-sign-in'));

    const { req, res } = await callback();

    expect(res.statusCode).toBe(401);
    expect(res.data?.problem).toBe('rejected');
    expect(req.session.user).toBeUndefined();
    expect(recordSignInFailure).toHaveBeenCalledWith('token_rejected');
  });
});
