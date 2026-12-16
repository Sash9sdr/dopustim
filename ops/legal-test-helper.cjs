'use strict';
const assert = require('node:assert/strict');

async function acceptTermsIfNeeded(page, formSelector, inspect) {
  const button = page.locator('#account-accept-terms');
  const form = page.locator(formSelector);
  await page.waitForFunction(({target}) => {
    const visible = node => node && node.getClientRects().length > 0;
    return visible(document.querySelector('#account-accept-terms')) || visible(document.querySelector(target));
  }, {target: formSelector});
  if (await button.isVisible()) {
    if (inspect) await inspect(button);
    await button.click();
  }
  await form.waitFor({state:'visible'});
}

async function acceptTermsByApi(page) {
  const result = await page.evaluate(async () => {
    const response = await fetch('/api/legal');
    if (!response.ok) return {status:response.status};
    const legal = await response.json();
    const update = await fetch('/api/legal',{
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({scope:legal.scope, action:'terms', version:legal.terms}),
    });
    return {status:update.status};
  });
  assert.equal(result.status, 200);
}

module.exports = {acceptTermsIfNeeded, acceptTermsByApi};
