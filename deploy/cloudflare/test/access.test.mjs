import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AccessError, forgetKeys, normaliseTeamDomain, verifyAccessJwt} from '../build/access.js';

const TEAM = 'https://demo-team.cloudflareaccess.com';
const AUD = 'aud-tag-123';
const NOW = 1_800_000_000;
const encode = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

async function keyPair(kid) {
  const pair = await crypto.subtle.generateKey({name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256'}, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return {kid, privateKey: pair.privateKey, jwk: {...jwk, kid, alg: 'RS256', use: 'sig'}};
}
async function sign(key, claims, header = {}) {
  const body = encode({alg: 'RS256', kid: key.kid, typ: 'JWT', ...header}) + '.' + encode(claims);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key.privateKey, new TextEncoder().encode(body));
  return body + '.' + Buffer.from(signature).toString('base64url');
}
const claims = (extra = {}) => ({iss: TEAM, aud: [AUD], email: 'rep@example.com', exp: NOW + 600, nbf: NOW - 10, ...extra});
const config = {teamDomain: TEAM, audience: AUD};

test('accepts a token signed by the team key for this application', async () => {
  forgetKeys();
  const key = await keyPair('k1');
  const urls = [];
  const fetchKeys = async url => { urls.push(url); return {keys: [key.jwk]}; };
  const verified = await verifyAccessJwt(await sign(key, claims()), config, fetchKeys, NOW);
  assert.equal(verified.email, 'rep@example.com');
  assert.deepEqual(urls, [TEAM + '/cdn-cgi/access/certs']);
  await verifyAccessJwt(await sign(key, claims()), config, fetchKeys, NOW);
  assert.equal(urls.length, 1, 'keys are cached');
});

test('rejects forged, foreign, expired and malformed tokens', async () => {
  forgetKeys();
  const key = await keyPair('k1');
  const attacker = await keyPair('k1');   // same key id, different key
  const fetchKeys = async () => ({keys: [key.jwk]});
  const rejects = async (token, why) =>
    assert.rejects(verifyAccessJwt(token, config, fetchKeys, NOW), AccessError, why);
  await rejects(await sign(attacker, claims()), 'forged signature');
  await rejects(await sign(key, claims({iss: 'https://other.cloudflareaccess.com'})), 'other team');
  await rejects(await sign(key, claims({aud: ['another-app']})), 'other application');
  await rejects(await sign(key, claims({exp: NOW - 120})), 'expired');
  await rejects(await sign(key, claims({nbf: NOW + 600})), 'not yet valid');
  await rejects(await sign(key, claims(), {alg: 'none'}), 'unsigned');
  await rejects(await sign(key, claims(), {kid: 'unknown'}), 'unknown key');
  await rejects('not.a.jwt', 'malformed');
  await rejects('only-one-part', 'malformed');
  const [header, payload] = (await sign(key, claims())).split('.');
  await rejects(header + '.' + encode({...claims(), email: 'someone-else@example.com'}) + '.' + (await sign(key, claims())).split('.')[2],
    'tampered claims');
  void payload;
});

test('fetches fresh keys when Cloudflare rotates them', async () => {
  forgetKeys();
  const old = await keyPair('old');
  const rotated = await keyPair('new');
  let published = [old.jwk];
  const fetchKeys = async () => ({keys: published});
  await verifyAccessJwt(await sign(old, claims()), config, fetchKeys, NOW);
  published = [old.jwk, rotated.jwk];
  const verified = await verifyAccessJwt(await sign(rotated, claims()), config, fetchKeys, NOW);
  assert.equal(verified.iss, TEAM);
});

test('team domain must be a Cloudflare Access domain', () => {
  assert.equal(normaliseTeamDomain('demo-team.cloudflareaccess.com/'), TEAM);
  assert.throws(() => normaliseTeamDomain('https://evil.example.com'), AccessError);
  assert.throws(() => normaliseTeamDomain('http://demo-team.cloudflareaccess.com'), AccessError);
});
