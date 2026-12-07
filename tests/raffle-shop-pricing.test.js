import test from 'node:test';
import assert from 'node:assert/strict';
import { quoteRaffleProduct } from '../raffle-shop-pricing.js';
const product = {id:'p1', categoryId:'c1', priceCents:1500, active:true};
test('quantity uses integer cents', () => {
  assert.equal(quoteRaffleProduct(product, 3).totalCents,4500);
});
test('best applicable discount wins without stacking', () => {
  const discounts = [
    {id:'a',active:true,scope:'store',kind:'percent',basisPoints:1000},
    {id:'b',active:true,scope:'category',targetId:'c1',kind:'fixed',amountCents:600},
    {id:'c',active:true,scope:'product',targetId:'other',kind:'fixed',amountCents:1500}
  ];
  const q = quoteRaffleProduct(product,2,discounts,1000);
  assert.equal(q.totalCents,1800);
  assert.equal(q.discountId,'b');
});
test('expired and future sales ignored', () => {
  const d = {active:true,scope:'store',kind:'fixed',amountCents:1000};
  assert.equal(quoteRaffleProduct(product,1,[{...d,endsAt:1000},{...d,startsAt:1001}],1000).totalCents,1500);
});
test('reject invalid quantities and inactive products', () => {
  assert.throws(() => quoteRaffleProduct(product,0));
  assert.throws(() => quoteRaffleProduct({...product,active:false},1));
});
test('fixed discount cannot make price negative', () => {
  assert.equal(quoteRaffleProduct(product,1,[{active:true,scope:'store',kind:'fixed',amountCents:2000}]).totalCents,0);
});
