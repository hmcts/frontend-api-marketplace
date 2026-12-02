import { expect } from 'chai';
import request from 'supertest';

import { MemoryStore, useDataStore } from '../../main/modules/store';
import { clearCatalogueCache } from '../../main/services/ApiCatalogue';
import { STUB_TENANT_ID, stubPortalUrl } from '../stubs/marketplace';

import { CATALOGUE, createdApplication, newAgent, signedInConsumer, testServer } from './helpers/consumer';
import { claimsFor, signInThroughEntra, stubEntra } from './helpers/entra';

const SLC = {
  shortCode: 'slc',
  title: 'Scheduling and Listing Court Schedule',
  catalogueName: 'api-cp-crime-schedulingandlisting-courtschedule',
};

/**
 * The consumer onboarding journey end to end, through the real app: create an account,
 * sign in, create an application, manage its
 * APIs and credentials, ask for production credentials, and tidy up.
 */
describe('Consumer onboarding journey', () => {
  beforeEach(() => {
    useDataStore(new MemoryStore());
    clearCatalogueCache();
  });

  describe('creating an account', () => {
    test('create_a_developer_account_should_open_entra_on_its_create_account_form', async () => {
      const agent = newAgent();

      await agent.get('/register').expect(res => expect(res.headers.location).to.equal('/sign-in?prompt=create'));
      await agent.get('/sign-in?prompt=create').expect(res => {
        const sentTo = new URL(res.headers.location);
        expect(sentTo.origin + sentTo.pathname).to.equal(stubEntra().authorizeEndpoint);
        expect(sentTo.searchParams.get('prompt')).to.equal('create');
      });
    });

    test('forgotten_your_password_should_go_to_sign_in_where_entra_offers_the_reset', async () => {
      await request(testServer())
        .get('/forgotten-password')
        .expect(res => expect(res.headers.location).to.equal('/sign-in'));
    });

    test('a_signed_in_user_asking_to_create_an_account_should_go_to_their_account', async () => {
      const agent = await signedInConsumer('ada@example.com');

      await agent.get('/register').expect(res => expect(res.headers.location).to.equal('/account'));
    });
  });

  describe('signing in', () => {
    test('the_first_sign_in_should_land_on_the_account_page', async () => {
      const agent = newAgent();

      await signInThroughEntra(agent, claimsFor('ada@example.com')).then(res =>
        expect(res.headers.location).to.equal('/account')
      );

      await agent.get('/account').expect(res => {
        expect(res.status).to.equal(200);
        expect(res.text).to.contain('ada@example.com');
        expect(res.text).to.not.contain('Organisation');
      });
    });

    test('later_sign_ins_should_land_on_the_account_page_too', async () => {
      const agent = await signedInConsumer('ada@example.com');
      await agent.post('/sign-out').expect(302);

      await signInThroughEntra(agent, claimsFor('ada@example.com')).then(res =>
        expect(res.headers.location).to.equal('/account')
      );
    });

    test('a_sign_in_asked_for_by_another_page_should_still_land_on_the_account_page', async () => {
      const agent = await signedInConsumer('ada@example.com');
      await agent.post('/sign-out');

      await agent
        .get('/account/production-credentials')
        .expect(res => expect(res.headers.location).to.equal('/sign-in'));
      await signInThroughEntra(agent, claimsFor('ada@example.com')).then(res =>
        expect(res.headers.location).to.equal('/account')
      );
    });

    test('cancelling_on_entra_should_leave_the_visitor_signed_out_and_say_so', async () => {
      const agent = newAgent();
      const started = await agent.get('/sign-in').expect(302);
      const state = new URL(started.headers.location).searchParams.get('state');

      await agent.get(`/auth/callback?error=access_denied&state=${state}`).expect(res => {
        expect(res.status).to.equal(400);
        expect(res.text).to.contain('There is a problem signing you in');
        expect(res.text).to.contain('href="/sign-in"');
      });
      await agent.get('/account').expect(res => expect(res.headers.location).to.equal('/sign-in'));
    });
  });

  describe('applications', () => {
    afterEach(() => stubEntra().reset());

    test('creating_an_application_should_show_the_secret_once_and_mask_it_afterwards', async () => {
      const agent = await signedInConsumer('ada@example.com');

      await agent
        .get('/account/applications')
        .expect(res => expect(res.text).to.contain('You have no applications yet'));
      await agent.get('/account/applications/new').expect(200);
      await agent
        .post('/account/applications/new/details')
        .type('form')
        .send({})
        .expect(res => {
          expect(res.status).to.equal(400);
          expect(res.text).to.contain('Enter an application name');
        });
      for (const name of ['Reports', 'Case-tracker']) {
        await agent
          .post('/account/applications/new/details')
          .type('form')
          .send({ name })
          .expect(res => expect(res.text).to.contain('Application name must be 8 to 50 letters, numbers or spaces'));
      }
      await agent.post('/account/applications/new/details').type('form').send({ name: 'Case tracker' });
      await agent
        .post('/account/applications/new/apis')
        .type('form')
        .send({})
        .expect(res => expect(res.text).to.contain('Select at least one API'));
      await agent
        .post('/account/applications/new/apis')
        .type('form')
        .send({ apis: [CATALOGUE[0].shortCode, CATALOGUE[1].shortCode] });

      await agent.get('/account/applications/new/check-answers').expect(res => {
        expect(res.text).to.contain('Case tracker');
        expect(res.text).to.contain('CP Crime Hearing API, Defendant Details');
        // Creating takes seconds in Entra and APIM: the button cannot be pressed twice, and the
        // message it reveals is empty until JavaScript fills it in.
        expect(res.text).to.match(/data-prevent-double-click="true"[^>]*id="create-application"/);
        expect(res.text).to.match(/id="create-status"[^>]*hidden/);
        expect(res.text).to.contain('id="create-status-dots" aria-hidden="true"');
      });

      const created = await agent.post('/account/applications/new/check-answers').expect(200);
      const secret = /id="client-secret"[^>]*>([^<]+)</.exec(created.text)?.[1] as string;
      const id = /href="\/account\/applications\/([0-9a-f-]{36})"/.exec(created.text)?.[1] as string;

      expect(created.text).to.contain('Application created');
      expect(created.text).to.contain('You will not be able to see it again');
      expect(secret).to.match(/^.{3}8Q~.{34}$/);
      // The Publisher ID and subscription keys are on the application's page, not here.
      expect(created.text).to.not.contain('Publisher ID');
      expect(created.text).to.not.contain('Subscription key');
      expect(created.text).to.contain('These credentials will not work yet');
      expect(created.text).to.contain(`data-access-url="/account/applications/${id}/access"`);

      const subscriptions = [...stubEntra().marketplace.subscriptions.entries()];
      expect(
        subscriptions.map(([name]) => name).every(name => /^amp-user\d{3}-[a-z0-9-]+-(hearing|defendant)$/.test(name))
      ).to.equal(true);
      expect(subscriptions.map(([, subscription]) => subscription.productId)).to.deep.equal([
        'cp-crime-hearing',
        'cp-crime-defendant-details',
      ]);

      await agent.get(`/account/applications/${id}`).expect(res => {
        expect(res.text).to.contain(`${secret.slice(0, 3)}****`);
        expect(res.text).to.not.contain(secret);
        // Each API has its own instructions, with its own Publisher ID.
        expect(res.text).to.contain(
          `id="publisher-id-${CATALOGUE[0].shortCode}">11111111-1111-1111-1111-111111111111<`
        );
        expect(res.text).to.contain(
          `id="publisher-id-${CATALOGUE[1].shortCode}">22222222-2222-2222-2222-222222222222<`
        );
        expect(res.text.match(/id="api-instructions-/g)).to.have.length(2);
      });

      await agent.post('/account/applications/new/check-answers').expect(302);
      await agent
        .get('/account/applications')
        .expect(res => expect(res.text.match(/>Case tracker</g)).to.have.length(1));
    });

    test('the_same_name_twice_should_be_refused_by_the_backend', async () => {
      const agent = await signedInConsumer('ada@example.com');
      await createdApplication(agent, 'Case tracker');

      await agent.post('/account/applications/new/details').type('form').send({ name: 'case tracker' }).expect(302);
      await agent.post('/account/applications/new/apis').type('form').send({ apis: CATALOGUE[0].shortCode });
      await agent.post('/account/applications/new/check-answers').expect(res => {
        expect(res.status).to.equal(400);
        expect(res.text).to.contain('You already have an application called case tracker');
      });
      expect(stubEntra().marketplace.applications.size).to.equal(1);
    });

    test('at_the_limit_the_journey_should_be_closed_with_the_reason', async () => {
      const agent = await signedInConsumer('ada@example.com');
      for (const name of ['Case tracker', 'Court lists', 'Hearing notes', 'Listing feed', 'Results viewer']) {
        await createdApplication(agent, name);
      }
      const reason =
        'You can have up to 5 applications. Delete an application you no longer need before you add another.';

      await agent.get('/account/applications').expect(res => {
        expect(res.text).to.contain(reason);
        expect(res.text).not.to.contain('id="add-application"');
      });
      await agent.get('/account/applications/new').expect(302).expect('Location', '/account/applications');
      await agent.get('/account/applications').expect(res => expect(res.text).to.contain('id="notice"'));
      await agent.post('/account/applications/new/details').type('form').send({ name: 'One too many' });
      await agent.post('/account/applications/new/apis').type('form').send({ apis: CATALOGUE[0].shortCode });
      await agent
        .post('/account/applications/new/check-answers')
        .expect(302)
        .expect('Location', '/account/applications');
      expect(stubEntra().marketplace.applications.size).to.equal(5);
    });

    test('access_should_be_retried_until_entra_can_assign_the_role', async () => {
      const agent = await signedInConsumer('ada@example.com');
      const id = await createdApplication(agent);
      stubEntra().marketplace.roleNotAssignableFor(1);

      const check = () => agent.post(`/account/applications/${id}/access`).set('Accept', 'application/json');
      await check().expect(res => expect(res.body).to.deep.equal({ state: 'pending' }));
      await check().expect(res => expect(res.body).to.deep.equal({ state: 'granted' }));

      expect(stubEntra().marketplace.applications.get(id)?.roles).to.deep.equal(['app.read']);
      await agent.get(`/account/applications/${id}`).expect(res => {
        expect(res.text).to.contain('id="access-granted"');
        expect(res.text).to.not.contain('These credentials will not work yet');
      });
    });

    test('access_that_graph_refuses_should_say_why_and_stop', async () => {
      const agent = await signedInConsumer('ada@example.com');
      const id = await createdApplication(agent);
      stubEntra().marketplace.refuseRoles(500);

      await agent
        .post(`/account/applications/${id}/access`)
        .set('Accept', 'application/json')
        .expect(res => {
          expect(res.body.state).to.equal('failed');
          expect(res.body.message).to.contain('AppRoleAssignment.ReadWrite.All');
        });
    });

    test('checking_access_without_javascript_should_come_back_to_the_application_with_the_outcome', async () => {
      const agent = await signedInConsumer('ada@example.com');
      const id = await createdApplication(agent);

      await agent
        .post(`/account/applications/${id}/access`)
        .type('form')
        .expect(res => expect(res.headers.location).to.equal(`/account/applications/${id}`));
      await agent.get(`/account/applications/${id}`).expect(res => {
        expect(res.text).to.contain('Case tracker can now call the APIs it is subscribed to.');
      });
    });

    test('an_api_that_cannot_be_subscribed_should_not_lose_the_secret', async () => {
      const agent = await signedInConsumer('ada@example.com');
      stubEntra().marketplace.failSubscriptions(502);

      await agent.post('/account/applications/new/details').type('form').send({ name: 'Case tracker' });
      await agent.post('/account/applications/new/apis').type('form').send({ apis: CATALOGUE[0].shortCode });
      await agent.post('/account/applications/new/check-answers').expect(res => {
        expect(res.status).to.equal(200);
        expect(res.text).to.match(/id="client-secret"[^>]*>.{3}8Q~/);
        expect(res.text).to.contain('These APIs could not be added just now: CP Crime Hearing API');
      });
    });

    test('each_apis_instructions_should_fold_away_right_under_its_own_row', async () => {
      const agent = await signedInConsumer('ada@example.com');
      await agent.post('/account/applications/new/details').type('form').send({ name: 'Court tracker' });
      await agent
        .post('/account/applications/new/apis')
        .type('form')
        .send({ apis: [CATALOGUE[0].shortCode, SLC.shortCode] });
      const created = await agent.post('/account/applications/new/check-answers').expect(200);
      const id = /href="\/account\/applications\/([0-9a-f-]{36})"/.exec(created.text)?.[1] as string;

      await agent.get(`/account/applications/${id}`).expect(res => {
        const rows = res.text.split('<tr class="govuk-table__row">').slice(2);
        const slcRow = rows.findIndex(row => row.includes(`>${SLC.title}<`));
        const hearingRow = rows.findIndex(row => row.includes(`>${CATALOGUE[0].title}<`));
        const slcPanel = rows[slcRow + 1];
        const hearingPanel = rows[hearingRow + 1];

        expect(res.text.match(/id="api-instructions-/g)).to.have.length(2);
        expect(slcPanel).to.match(new RegExp(`colspan="2"[\\s\\S]*id="api-instructions-${SLC.shortCode}"`));
        expect(slcPanel).to.match(new RegExp(`<summary[\\s\\S]*?How to get an access token and call ${SLC.title}`));
        expect(hearingPanel).to.match(
          new RegExp(`<summary[\\s\\S]*?How to get an access token and call ${CATALOGUE[0].title}`)
        );
        expect(slcPanel).to.contain(`https://login.microsoftonline.com/${STUB_TENANT_ID}/oauth2/v2.0/token`);
        expect(slcPanel).to.contain('client_secret=&lt;client_secret&gt;');
        // Each panel has its own Publisher ID at the top, before its token request, and not the other's.
        expect(slcPanel).to.match(
          new RegExp(
            `id="publisher-id-${SLC.shortCode}">33333333-3333-3333-3333-333333333333<[\\s\\S]*id="token-request-`
          )
        );
        expect(slcPanel).to.contain('scope=33333333-3333-3333-3333-333333333333/.default');
        expect(slcPanel).to.not.contain('11111111-1111-1111-1111-111111111111');
        expect(hearingPanel).to.contain('scope=11111111-1111-1111-1111-111111111111/.default');
        expect(hearingPanel).to.not.contain('33333333-3333-3333-3333-333333333333');
        // Each panel shows the token request alone and sends the consumer to that API's own page
        // in the developer portal.
        expect(slcPanel).to.contain(`href="${stubPortalUrl(SLC.shortCode)}"`);
        expect(hearingPanel).to.contain(`href="${stubPortalUrl(CATALOGUE[0].shortCode)}"`);
        expect(res.text).to.not.contain('hmcts.github.io');
        expect(slcPanel).to.not.contain('curl --request GET');
      });
    });

    test('viewing_an_api_should_show_the_key_from_apim_but_not_the_publisher_id', async () => {
      const agent = await signedInConsumer('ada@example.com');
      const id = await createdApplication(agent);
      const [subscription] = [...stubEntra().marketplace.subscriptions.values()];

      await agent.get(`/account/applications/${id}/apis/${CATALOGUE[0].shortCode}`).expect(res => {
        expect(res.status).to.equal(200);
        expect(res.text).to.not.contain('Publisher ID');
        expect(res.text).to.contain(`id="subscription-key">${subscription.primaryKey}<`);
      });
      await agent.get(`/account/applications/${id}/apis/api-not-subscribed`).expect(404);
    });

    test('adding_and_removing_apis_should_say_what_changed', async () => {
      const agent = await signedInConsumer('ada@example.com');
      const id = await createdApplication(agent);
      const [original] = [...stubEntra().marketplace.subscriptions.keys()];

      await agent
        .post(`/account/applications/${id}/apis`)
        .type('form')
        .send({ apis: CATALOGUE[1].shortCode })
        .expect(res => expect(res.headers.location).to.equal(`/account/applications/${id}`));

      await agent.get(`/account/applications/${id}`).expect(res => {
        expect(res.text).to.contain('APIs updated: 1 added, 1 removed');
        expect(res.text).to.contain('Defendant Details');
        expect(res.text).to.not.contain('CP Crime Hearing API');
      });
      expect(stubEntra().marketplace.subscriptions.has(original), 'the removed key is revoked').to.equal(false);
      expect(stubEntra().marketplace.subscriptions.size).to.equal(1);
    });

    test('regenerating_should_show_the_new_secret_once_and_leave_it_masked_afterwards', async () => {
      const agent = await signedInConsumer('ada@example.com');
      const id = await createdApplication(agent);

      await agent
        .get(`/account/applications/${id}/secret`)
        .expect(res => expect(res.text).to.contain('Regenerate client secret'));

      await agent
        .post(`/account/applications/${id}/secret`)
        .type('form')
        .send({})
        .expect(res => expect(res.headers.location).to.equal(`/account/applications/${id}/secret/new`));

      let shown = '';
      await agent.get(`/account/applications/${id}/secret/new`).expect(res => {
        expect(res.text).to.contain('Client secret regenerated');
        expect(res.text).to.contain('26 November 2028');
        shown = /id="client-secret"[^>]*>([^<]+)</.exec(res.text)?.[1] ?? '';
        expect(shown).to.have.length.greaterThan(10);
      });

      await agent.get(`/account/applications/${id}/secret/new`).expect(res => {
        expect(res.text).to.contain('The client secret is no longer shown');
        expect(res.text).to.not.contain(shown);
      });

      await agent.get(`/account/applications/${id}`).expect(res => {
        expect(res.text).to.contain(`${shown.slice(0, 3)}****`);
        expect(res.text).to.not.contain(shown);
      });
    });

    test('a_regenerate_on_an_application_that_is_not_the_callers_should_be_not_found', async () => {
      const ada = await signedInConsumer('ada@example.com');
      const id = await createdApplication(ada);
      const grace = await signedInConsumer('grace@example.com');

      const page = await grace.get(`/account/applications/${id}/secret`);
      const posted = await grace.post(`/account/applications/${id}/secret`).type('form').send({});

      expect(page.status).to.equal(404);
      expect(posted.status).to.equal(404);
    });

    test('deleting_should_remove_the_application_and_its_keys', async () => {
      const agent = await signedInConsumer('ada@example.com');
      const id = await createdApplication(agent);

      await agent.get(`/account/applications/${id}/delete`).expect(res => expect(res.text).to.contain('Are you sure'));
      await agent
        .post(`/account/applications/${id}/delete`)
        .type('form')
        .send({ confirm: 'yes' })
        .expect(res => expect(res.headers.location).to.equal('/account/applications'));

      await agent
        .get('/account/applications')
        .expect(res => expect(res.text).to.contain('Case tracker has been deleted'));
      await agent.get(`/account/applications/${id}`).expect(404);
      expect(stubEntra().marketplace.subscriptions.size).to.equal(0);
    });

    test('one_user_should_not_be_able_to_see_another_users_application', async () => {
      const owner = await signedInConsumer('ada@example.com');
      const id = await createdApplication(owner);
      const stranger = await signedInConsumer('charles@example.com');

      expect((await stranger.get(`/account/applications/${id}`)).status).to.equal(404);
      expect((await stranger.post(`/account/applications/${id}/access`).type('form')).status).to.equal(404);
      expect(
        (await stranger.post(`/account/applications/${id}/delete`).type('form').send({ confirm: 'yes' })).status
      ).to.equal(404);
      expect((await owner.get(`/account/applications/${id}`)).status, 'the owner still has it').to.equal(200);
    });

    test('a_user_the_backend_no_longer_knows_should_be_asked_to_sign_in_again', async () => {
      const agent = await signedInConsumer('ada@example.com');
      stubEntra().savedUsers.delete(claimsFor('ada@example.com').oid);

      await agent.get('/account/applications').expect(res => expect(res.headers.location).to.equal('/sign-in'));
      await agent.get('/account').expect(res => expect(res.headers.location).to.equal('/sign-in'));
    });
  });

  describe('production credentials', () => {
    test('a_user_with_no_applications_should_be_told_to_create_one', async () => {
      const agent = await signedInConsumer('ada@example.com');

      await agent.get('/account/production-credentials').expect(res => {
        expect(res.text).to.contain('You need an application that has been tested in the sandbox first');
        expect(res.text).to.contain('href="/account/applications/new"');
      });
    });

    test('submitting_a_request_should_give_a_reference_that_can_be_followed', async () => {
      const agent = await signedInConsumer('ada@example.com');
      const id = await createdApplication(agent);

      await agent.get(`/account/production-credentials?application=${id}`).expect(res => {
        expect(res.text).to.contain(`value="${id}" checked`);
        expect(res.text).to.contain('Submitting this form does not give you access to the API or its data.');
        expect(res.text).to.contain('We aim to tell');
        expect(res.text).to.contain('type="radio" value="moj"');
        expect(res.text).to.not.contain('<select');
        expect(res.text).to.contain('Team name (and organisation if external to HMCTS?)');
        expect(res.text).to.contain('name="data-request"');
        expect(res.text).to.contain('Who will have access to, or receive, the data?');
        expect(res.text).to.contain('Briefly explain who will receive the data and why');
        expect(res.text).to.contain('Will you combine or link the API data with other data?');
        expect(res.text).to.contain('Briefly describe the other data and what the combined data will be used for?');
        expect(res.text).not.to.contain('proposed-outputs');
        expect(res.text).to.contain('Why do you need access and how will you use the data?');
        expect(res.text).to.contain('For each API, briefly describe the business purpose');
        expect(res.text).to.not.contain('for each API selected in the above application');
        expect(res.text).to.not.contain('name="dpia"');
        expect(res.text).to.not.contain('name="declaration"');
        expect(res.text).to.not.contain('name="dsa"');
        expect(res.text).to.not.contain('name="security-contact"');
        expect(res.text).to.not.contain('name="use-case"');
      });
      await agent
        .post('/account/production-credentials')
        .type('form')
        .send({})
        .expect(res => {
          expect(res.status).to.equal(400);
          expect(res.text).to.contain('Select the application you need production credentials for');
          expect(res.text).to.contain('Select who will have access to, or receive, the data');
        });
      await agent
        .post('/account/production-credentials')
        .type('form')
        .send({
          application: id,
          'organisation-type': 'external',
          organisation: 'Analytical Engines Ltd',
          'go-live-day': '1',
          'go-live-month': '4',
          'go-live-year': String(new Date().getFullYear() + 1),
          'call-volume': 'medium',
          'data-request': 'Hearing outcomes, used with court listings.',
          'data-recipients': ['own-team', 'supplier'],
          'data-recipients-explanation': 'Our delivery partner runs the ingest.',
          'data-combined': 'yes',
          'data-combined-description': 'Joined to our case tracker to measure turnaround.',
        })
        .expect(res => expect(res.headers.location).to.equal('/account/production-credentials/check-answers'));

      await agent.get('/account/production-credentials/check-answers').expect(res => {
        expect(res.text).to.contain('Case tracker');
        expect(res.text).to.contain('1 April');
        expect(res.text).to.contain('Other external organisation');
        expect(res.text).to.contain('Me/my immediate team only');
      });

      const confirmation = await agent.post('/account/production-credentials/check-answers').expect(200);
      const reference = /id="confirmation-reference">(AMP-[A-Z2-9]{8})</.exec(confirmation.text)?.[1] as string;
      expect(reference).to.be.a('string');

      // The triage answers are read back from the backend rather than the session, so this is
      // what catches a field the submission names differently from the one the backend stores.
      await agent.get(`/account/production-credentials/${reference}`).expect(res => {
        expect(res.text).to.contain(reference);
        expect(res.text).to.contain('Submitted');
        expect(res.text).to.contain('Other external organisation');
        expect(res.text).to.contain('Supplier/contract/delivery partner');
        expect(res.text).to.contain('Our delivery partner runs the ingest.');
        expect(res.text).to.contain('Joined to our case tracker to measure turnaround.');
      });
      await agent.get('/account').expect(res => {
        expect(res.text).to.contain(`href="/account/production-credentials/${reference}"`);
        expect(res.text).to.contain('Production credentials');
      });

      const stranger = await signedInConsumer('charles@example.com');
      await stranger.get(`/account/production-credentials/${reference}`).expect(404);

      await agent.get(`/account/applications/${id}`).expect(res => {
        expect(res.text).to.contain(`href="/account/production-credentials/${reference}"`);
        expect(res.text).to.contain('View production request');
        expect(res.text).to.not.contain('request production credentials');
      });
      await agent.get('/account/production-credentials').expect(res => {
        expect(res.text).to.contain('You need an application that has been tested');
      });
    });

    test('a_go_live_date_in_the_past_should_be_refused', async () => {
      const agent = await signedInConsumer('ada@example.com');

      await agent
        .post('/account/production-credentials')
        .type('form')
        .send({ 'go-live-day': '31', 'go-live-month': '2', 'go-live-year': '2030' })
        .expect(res => expect(res.text).to.contain('Enter a real go-live date'));
      await agent
        .post('/account/production-credentials')
        .type('form')
        .send({ 'go-live-day': '1', 'go-live-month': '1', 'go-live-year': '2020' })
        .expect(res => expect(res.text).to.contain('The go-live date must be in the future'));
    });
  });

  describe('what a backend call carries', () => {
    test('a_signed_in_consumer_should_send_only_the_id_token', async () => {
      const agent = await signedInConsumer('ada@example.com');

      await createdApplication(agent, 'Token carrier');

      expect(stubEntra().lastBackendAuthorization).to.match(/^Bearer \S+\.\S+\.\S+$/);
      expect(stubEntra().lastBackendRequestingUserId).to.equal(undefined);
    });
  });
});
