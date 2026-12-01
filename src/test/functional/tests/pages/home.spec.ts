import { test } from '../../fixtures';

test.describe('Home page', () => {
  test('loading_the_home_page_should_show_the_heading', { tag: ['@smoke', '@AMP-1247'] }, async ({ homePage }) => {
    await homePage.goto();
    await homePage.expectVisibleElements();
    await homePage.expectHeadingToContainText('HMCTS API Marketplace');
  });

  test(
    'the_home_page_should_have_no_accessibility_violations',
    { tag: ['@a11y', '@AMP-1247'] },
    async ({ axeUtils, homePage }) => {
      await homePage.goto();
      await axeUtils.audit();
    }
  );
});
