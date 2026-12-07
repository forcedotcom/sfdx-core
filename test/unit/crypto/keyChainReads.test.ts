/*
 * Copyright 2026, Salesforce, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { expect } from 'chai';
import { Crypto } from '../../../src/crypto/crypto';
import { KeyChain } from '../../../src/crypto/keyChainImpl';
import { Cache } from '../../../src/util/cache';
import { TestContext } from '../../../src/testSetup';

const KEY = 'f699321865468a386434e78b3a4a5cf3b151e09a4391741e06fdbe8272ac07c0';

describe('Crypto keychain reads', () => {
  const $$ = new TestContext();
  let reads: number;
  let failRead: boolean;

  const keychain = {
    setPassword: (_opts: unknown, cb: (err: Error | undefined) => void) => cb(undefined),
    getPassword: (_opts: unknown, cb: (err: Error | undefined, password?: string) => void) => {
      reads += 1;
      setImmediate(() => (failRead ? cb(new Error('keychain locked')) : cb(undefined, KEY)));
    },
  } as unknown as KeyChain;

  const startCrypto = (): Promise<Crypto> => Crypto.create({ keychain });

  const resetSharedState = (): void => {
    Cache.instance().clear();
    // @ts-expect-error Using a private static method for testing
    Crypto.unsetCryptoVersion();
  };

  beforeEach(() => {
    $$.SANDBOXES.CRYPTO.restore();
    resetSharedState();
    reads = 0;
    failRead = false;
  });

  afterEach(resetSharedState);

  it('reads the keychain once when several instances start together', async () => {
    const cryptos = await Promise.all([startCrypto(), startCrypto(), startCrypto()]);

    expect(reads).to.equal(1);
    expect(cryptos[2].decrypt(cryptos[0].encrypt('secret'))).to.equal('secret');
    cryptos.forEach((crypto) => crypto.close());
  });

  it('gives a failed read to every waiting instance, then reads again', async () => {
    failRead = true;
    const results = await Promise.allSettled([startCrypto(), startCrypto()]);

    expect(results.map((result) => result.status)).to.deep.equal(['rejected', 'rejected']);
    expect(reads).to.equal(1);

    failRead = false;
    (await startCrypto()).close();

    expect(reads).to.equal(2);
  });
});
