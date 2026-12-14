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
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { expect } from 'chai';

describe('startup load', () => {
  it('does not load the packages that only rare paths use', () => {
    const script = `
      require('ts-node/register/transpile-only');
      require(${JSON.stringify(join(__dirname, '..', '..', 'src', 'index.ts'))});
      console.log(JSON.stringify(Object.keys(require.cache)));
    `;
    const loaded = JSON.parse(
      execFileSync(process.execPath, ['-e', script], { cwd: join(__dirname, '..', '..'), encoding: 'utf8' })
    ) as string[];
    const inPackage = (name: string): boolean => loaded.some((file) => file.includes(join('node_modules', name, '')));

    // the check can see loaded packages
    expect(inPackage('pino')).to.equal(true);
    expect(
      ['ajv', 'fast-levenshtein', 'js2xmlparser', 'jsonwebtoken', 'jszip', 'memfs'].filter(inPackage)
    ).to.deep.equal([]);
  });
});
