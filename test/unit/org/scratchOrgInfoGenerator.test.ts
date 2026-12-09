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

import * as fs from 'node:fs';
import * as sinon from 'sinon';
import { expect } from 'chai';
import { stubMethod, stubInterface } from '@salesforce/ts-sinon';
import { MockTestOrgData, shouldThrow, TestContext } from '../../../src/testSetup';
import { Org } from '../../../src/org/org';
import { Connection } from '../../../src/org/connection';
import {
  ScratchOrgInfoPayload,
  getAncestorIds,
  generateScratchOrgInfo,
  getScratchOrgInfoPayload,
} from '../../../src/org/scratchOrgInfoGenerator';
import { SfProjectJson } from '../../../src/sfProject';
import { Messages } from '../../../src/messages';

const packageId = '05iB0000000cWwnIAE';
const packageVersionSubscriberId = '04tB0000000cWwnIAE';
const badPackageId = '03iB0000000cWwnIAE';

Messages.importMessagesDirectory(__dirname);
const messages = Messages.loadMessages('@salesforce/core', 'scratchOrgInfoGenerator');

describe('scratchOrgInfoGenerator', () => {
  const $$ = new TestContext();

  describe('ancestorIds', () => {
    const testData = new MockTestOrgData();

    beforeEach(async () => {
      await $$.stubAuths(testData);

      stubMethod($$.SANDBOX, Org, 'create').resolves(Org.prototype);
      stubMethod($$.SANDBOX, Org.prototype, 'getConnection').returns(Connection.prototype);
      stubMethod($$.SANDBOX, Connection.prototype, 'singleRecordQuery')
        .withArgs(`SELECT Id FROM Package2Version WHERE SubscriberPackageVersionId = '${packageVersionSubscriberId}'`, {
          tooling: true,
        })
        .resolves({ Id: packageId, IsReleased: true })
        .withArgs(
          `SELECT Id, IsReleased FROM Package2Version WHERE Package2Id = '${packageId}' AND MajorVersion = 4 AND MinorVersion = 0 AND PatchVersion = 0 and IsReleased = true`,
          {
            tooling: true,
          }
        )
        .resolves({ Id: packageId, IsReleased: true })
        .withArgs(
          'SELECT Id FROM Package2Version ' +
            `WHERE Package2Id = '${packageId}' AND IsReleased = True AND IsDeprecated = False AND PatchVersion = 0 ` +
            'ORDER BY MajorVersion Desc, MinorVersion Desc, PatchVersion Desc, BuildNumber Desc LIMIT 1',
          {
            tooling: true,
          }
        )
        .resolves({ Id: packageId, IsReleased: true });
    });

    describe('basic ids', () => {
      it('Should parse 05i ancestorId keys in sfdx-project.json', async () => {
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              {
                path: 'foo',
                package: 'fooPkgName',
                versionNumber: '4.7.0.NEXT',
                ancestorId: packageId,
                default: true,
              },
            ],
            packageAliases: { alias: packageId },
          },
        });
        expect(
          await getAncestorIds(
            {} as unknown as ScratchOrgInfoPayload,
            await SfProjectJson.create(),
            await Org.create({})
          )
        ).to.equal(packageId);
      });
      it('Should parse 04t ancestorId keys in sfdx-project.json', async () => {
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              {
                path: 'foo',
                package: 'fooPkgName',
                versionNumber: '4.7.0.NEXT',
                ancestorId: packageVersionSubscriberId,
                default: true,
              },
            ],
            packageAliases: { alias: packageId },
          },
        });
        expect(
          await getAncestorIds(
            {} as unknown as ScratchOrgInfoPayload,
            await SfProjectJson.create(),
            await Org.create({})
          )
        ).to.equal(packageId);
      });
      it('Should throw on a bad ID', async () => {
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              { path: 'foo', package: 'fooPkgName', versionNumber: '4.7.0.NEXT', ancestorId: 'ABC', default: true },
            ],
          },
        });

        try {
          await shouldThrow(
            getAncestorIds(
              { package2AncestorIds: 'foo' } as unknown as ScratchOrgInfoPayload,
              await SfProjectJson.create(),
              await Org.create({})
            )
          );
        } catch (err) {
          expect(err).to.exist;
        }
      });
      it('Should throw on a bad returned Id', async () => {
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              {
                path: 'foo',
                package: packageId,
                versionNumber: '4.7.0.NEXT',
                ancestorId: 'ABC',
                ancestorVersion: '4.0.0.0',
                default: true,
              },
            ],
            packageAliases: { alias: packageId },
          },
        });

        try {
          await shouldThrow(
            getAncestorIds(
              { ancestorId: 'foABCo' } as unknown as ScratchOrgInfoPayload,
              await SfProjectJson.create(),
              await Org.create({})
            )
          );
        } catch (err) {
          expect(err).to.exist;
        }
      });
    });

    describe('multiple ancestors', () => {
      it('Should merge duplicated ancestors', async () => {
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              { path: 'foo', package: 'fooPkgName', versionNumber: '4.7.0.NEXT', ancestorId: packageId, default: true },
              { path: 'bar', package: 'barPkgName', versionNumber: '4.7.0.NEXT', ancestorId: packageId },
            ],
            packageAliases: { alias: packageId },
          },
        });

        expect(
          await getAncestorIds(
            {} as unknown as ScratchOrgInfoPayload,
            await SfProjectJson.create(),
            await Org.create({})
          )
        ).to.equal(packageId);
      });

      it('Should join multiple ancestors', async () => {
        const otherPackageId = packageId.replace('W', 'Q');
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              {
                path: 'foo',
                package: 'fooPkgName',
                versionNumber: '4.7.0.NEXT',
                ancestorId: packageId,
                default: true,
              },
              { path: 'bar', package: 'barPkgName', versionNumber: '4.7.0.NEXT', ancestorId: otherPackageId },
            ],
            packageAliases: { alias: packageId },
          },
        });

        expect(
          await getAncestorIds(
            {} as unknown as ScratchOrgInfoPayload,
            await SfProjectJson.create(),
            await Org.create({})
          )
        ).to.equal(`${packageId};${otherPackageId}`);
      });
    });

    describe('unusual projects', () => {
      it('Should return an error if the package2AncestorIds key is included in the scratch org definition', async () => {
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              {
                path: 'foo',
                package: 'fooPkgName',
                versionNumber: '4.7.0.NEXT',
                ancestorId: packageVersionSubscriberId,
                default: true,
              },
            ],
          },
        });

        try {
          await shouldThrow(
            getAncestorIds(
              { package2AncestorIds: 'foo' } as unknown as ScratchOrgInfoPayload,
              await SfProjectJson.create(),
              await Org.create({})
            )
          );
        } catch (err) {
          expect(err).to.exist;

          expect((err as Error).message).to.equal(messages.getMessage('Package2AncestorsIdsKeyNotSupportedError'));
        }
      });

      it('Should return empty string with no ancestors', async () => {
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              {
                path: 'foo',
                package: 'fooPkgName',
              },
            ],
          },
        });
        expect(
          await getAncestorIds(
            {} as unknown as ScratchOrgInfoPayload,
            await SfProjectJson.create(),
            await Org.create({})
          )
        ).to.equal('');
      });
    });

    describe('aliases as ancestorId', () => {
      it('Should resolve an alias', async () => {
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              {
                path: 'foo',
                package: 'fooPkgName',
                versionNumber: '4.7.0.NEXT',
                ancestorId: 'alias',
                default: true,
              },
            ],
            packageAliases: { alias: packageId },
          },
        });
        expect(
          await getAncestorIds(
            {} as unknown as ScratchOrgInfoPayload,
            await SfProjectJson.create(),
            await Org.create({})
          )
        ).to.equal(packageId);
      });

      it('Should resolve an alias packageAliases is undefined', async () => {
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              {
                path: 'foo',
                package: 'fooPkgName',
                versionNumber: '4.7.0.NEXT',
                ancestorId: 'alias',
                default: true,
              },
            ],
          },
        });

        try {
          await shouldThrow(
            getAncestorIds({} as unknown as ScratchOrgInfoPayload, await SfProjectJson.create(), await Org.create({}))
          );
        } catch (err) {
          expect(err).to.exist;
        }
      });

      it('Should throw on unresolvable alias', async () => {
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              {
                path: 'foo',
                package: 'fooPkgName',
                versionNumber: '4.7.0.NEXT',
                ancestorId: 'alias',
                default: true,
              },
            ],
            packageAliases: { notTheAlias: packageId },
          },
        });
        try {
          await shouldThrow(
            getAncestorIds(
              { package2AncestorIds: 'foo' } as unknown as ScratchOrgInfoPayload,
              await SfProjectJson.create(),
              await Org.create({})
            )
          );
        } catch (err) {
          expect(err).to.exist;
        }
      });
    });

    describe('ancestorVersion', () => {
      it('Should throw on an invalid ancestorVersion', async () => {
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              {
                path: 'foo',
                package: 'fooPkgName',
                versionNumber: '4.7.0.NEXT',
                ancestorVersion: '5.0',
                default: true,
              },
            ],
            packageAliases: { alias: packageId },
          },
        });

        try {
          await shouldThrow(
            getAncestorIds({} as unknown as ScratchOrgInfoPayload, await SfProjectJson.create(), await Org.create({}))
          );
        } catch (err) {
          expect(err).to.exist;

          expect((err as Error).message).to.equal(messages.getMessage('InvalidAncestorVersionFormatError', ['5.0']));
        }
      });

      it('Should resolve an alias ancestor version', async () => {
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              {
                path: 'foo',
                package: 'fooPkgName',
                versionNumber: '4.7.0.NEXT',
                ancestorVersion: '4.0.0.0',
                default: true,
              },
            ],
            packageAliases: { fooPkgName: packageId },
          },
        });
        expect(
          await getAncestorIds(
            {} as unknown as ScratchOrgInfoPayload,
            await SfProjectJson.create(),
            await Org.create({})
          )
        ).to.equal(packageId);
      });

      it('Should resolve via HIGHEST ancestorVersion', async () => {
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              {
                path: 'foo',
                package: 'fooPkgName',
                versionNumber: '4.7.0.NEXT',
                ancestorVersion: 'HIGHEST',
                default: true,
              },
            ],
            packageAliases: { fooPkgName: packageId },
          },
        });

        expect(
          await getAncestorIds(
            {} as unknown as ScratchOrgInfoPayload,
            await SfProjectJson.create(),
            await Org.create({})
          )
        ).to.equal(packageId);
      });

      it('Should resolve via NONE ancestorVersion', async () => {
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              {
                path: 'foo',
                package: 'fooPkgName',
                versionNumber: '4.7.0.NEXT',
                ancestorVersion: 'NONE',
                default: true,
              },
            ],
            packageAliases: { fooPkgName: packageId },
          },
        });

        expect(
          await getAncestorIds(
            {} as unknown as ScratchOrgInfoPayload,
            await SfProjectJson.create(),
            await Org.create({})
          )
        ).to.equal('');
      });
      it('Should resolve via HIGHEST ancestorId', async () => {
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              { path: 'foo', package: 'fooPkgName', versionNumber: '4.7.0.NEXT', ancestorId: 'HIGHEST', default: true },
            ],
            packageAliases: { fooPkgName: packageId },
          },
        });

        expect(
          await getAncestorIds(
            {} as unknown as ScratchOrgInfoPayload,
            await SfProjectJson.create(),
            await Org.create({})
          )
        ).to.equal(packageId);
      });

      it('Should resolve via NONE ancestorId', async () => {
        $$.setConfigStubContents('SfProjectJson', {
          contents: {
            packageDirectories: [
              { path: 'foo', package: 'fooPkgName', versionNumber: '4.7.0.NEXT', ancestorId: 'NONE', default: true },
            ],
            packageAliases: { fooPkgName: packageId },
          },
        });
        expect(
          await getAncestorIds(
            {} as unknown as ScratchOrgInfoPayload,
            await SfProjectJson.create(),
            await Org.create({})
          )
        ).to.equal('');
      });
    });
  });

  describe('throws on singleRecordQuery', () => {
    const sandbox = sinon.createSandbox();
    beforeEach(() => {
      stubMethod(sandbox, Org, 'create').resolves(Org.prototype);
      stubMethod(sandbox, Org.prototype, 'getConnection').returns(Connection.prototype);
      stubMethod(sandbox, Connection.prototype, 'singleRecordQuery')
        .withArgs(`SELECT Id FROM Package2Version WHERE SubscriberPackageVersionId = '${packageVersionSubscriberId}'`, {
          tooling: true,
        })
        .rejects()
        .withArgs(
          `SELECT Id, IsReleased FROM Package2Version WHERE Package2Id = '${packageId}' AND MajorVersion = 4 AND MinorVersion = 0 AND PatchVersion = 0 and IsReleased = true`,
          {
            tooling: true,
          }
        )
        .rejects();
    });
    afterEach(() => {
      sandbox.restore();
    });

    after(() => {
      sandbox.restore();
    });

    describe('basic ids throw', () => {
      it('Should throw on a bad returned Id', async () => {
        const projectJson = stubInterface<SfProjectJson>(sandbox, {
          getPackageDirectories: () => [
            {
              path: 'foo',
              package: packageId,
              versionNumber: '4.7.0.NEXT',
              ancestorId: 'ABC',
              ancestorVersion: '4.0.0.0',
            },
          ],
          get: (arg: string) => {
            if (arg === 'packageAliases') {
              return { alias: packageId };
            }
          },
        });
        try {
          await shouldThrow(
            getAncestorIds(
              { ancestorId: 'ABC' } as unknown as ScratchOrgInfoPayload,
              projectJson as unknown as SfProjectJson,
              await Org.create({})
            )
          );
        } catch (err) {
          expect(err).to.exist;
        }
      });
    });
  });

  describe('different ancestorId', () => {
    const sandbox = sinon.createSandbox();
    beforeEach(() => {
      stubMethod(sandbox, Org, 'create').resolves(Org.prototype);
      stubMethod(sandbox, Org.prototype, 'getConnection').returns(Connection.prototype);
      stubMethod(sandbox, Connection.prototype, 'singleRecordQuery')
        .withArgs(`SELECT Id FROM Package2Version WHERE SubscriberPackageVersionId = '${packageVersionSubscriberId}'`, {
          tooling: true,
        })
        .resolves({ Id: badPackageId, IsReleased: true })
        .withArgs(
          `SELECT Id, IsReleased FROM Package2Version WHERE Package2Id = '${badPackageId}' AND MajorVersion = 4 AND MinorVersion = 0 AND PatchVersion = 0 and IsReleased = true`,
          {
            tooling: true,
          }
        )
        .resolves({ Id: badPackageId, IsReleased: true });
    });
    afterEach(() => {
      sandbox.restore();
    });

    after(() => {
      sandbox.restore();
    });

    describe('Invalid ancestorId throws', () => {
      it('Should throw on a bad packageAliases', async () => {
        const projectJson = stubInterface<SfProjectJson>(sandbox, {
          getPackageDirectories: () => [
            {
              path: 'foo',
              package: badPackageId,
              versionNumber: '4.7.0.NEXT',
              ancestorId: badPackageId,
            },
          ],
          get: (arg: string) => {
            if (arg === 'packageAliases') {
              return { alias: packageId };
            }
          },
        });
        try {
          await shouldThrow(
            getAncestorIds(
              { ancestorId: 'ABC' } as unknown as ScratchOrgInfoPayload,
              projectJson as unknown as SfProjectJson,
              await Org.create({})
            )
          );
        } catch (err) {
          expect(err).to.exist;
        }
      });
    });
  });

  describe('generateScratchOrgInfo', () => {
    const testData = new MockTestOrgData();
    describe('with clientId', () => {
      beforeEach(async () => {
        await $$.stubAuths(testData);
      });

      it('Generates empty package2AncestorIds scratch org property', async () => {
        expect(
          await generateScratchOrgInfo({
            hubOrg: await Org.create({ aliasOrUsername: testData.username }),
            scratchOrgInfoPayload: {} as ScratchOrgInfoPayload,
            nonamespace: false,
            ignoreAncestorIds: false,
          })
        ).to.deep.equal({
          orgName: 'Company',
          package2AncestorIds: '',
          connectedAppCallbackUrl: 'http://localhost:1717/OauthRedirect',
          connectedAppConsumerKey: testData.clientId,
        });
      });
      it('Generates empty package2AncestorIds scratch org property with hasPackages', async () => {
        // stubMethod(sandbox, SfProjectJson.prototype, 'hasPackages').returns(true);
        // stubMethod(sandbox, SfProjectJson.prototype, 'isGlobal').returns(true);
        expect(
          await generateScratchOrgInfo({
            hubOrg: await Org.create({ aliasOrUsername: testData.username }),
            scratchOrgInfoPayload: {} as ScratchOrgInfoPayload,
            nonamespace: false,
            ignoreAncestorIds: false,
          })
        ).to.deep.equal({
          orgName: 'Company',
          package2AncestorIds: '',
          connectedAppConsumerKey: testData.clientId,
          connectedAppCallbackUrl: 'http://localhost:1717/OauthRedirect',
        });
      });
      it('Generates the package2AncestorIds scratch org property with ignoreAncestorIds', async () => {
        expect(
          await generateScratchOrgInfo({
            hubOrg: await Org.create({ aliasOrUsername: testData.username }),
            scratchOrgInfoPayload: {} as ScratchOrgInfoPayload,
            nonamespace: false,
            ignoreAncestorIds: true,
          })
        ).to.deep.equal({
          orgName: 'Company',
          package2AncestorIds: '',
          connectedAppConsumerKey: testData.clientId,
          connectedAppCallbackUrl: 'http://localhost:1717/OauthRedirect',
        });
      });
    });
    describe('no client id', () => {
      const orgWithoutClientId = new MockTestOrgData();
      // @ts-expect-error - cannot assign undefined to string
      orgWithoutClientId.clientId = undefined;
      beforeEach(async () => {
        // $$.restore();
        await $$.stubAuths(orgWithoutClientId);
      });
      it('Generates the package2AncestorIds scratch org property with ignoreAncestorIds no clientId with connectedAppConsumerKey', async () => {
        expect(
          await generateScratchOrgInfo({
            hubOrg: await Org.create({ aliasOrUsername: orgWithoutClientId.username }),
            scratchOrgInfoPayload: {
              connectedAppConsumerKey: orgWithoutClientId.clientId,
            } as ScratchOrgInfoPayload,
            nonamespace: false,
            ignoreAncestorIds: true,
          })
        ).to.deep.equal({
          orgName: 'Company',
          package2AncestorIds: '',
          connectedAppConsumerKey: 'PlatformCLI',
          connectedAppCallbackUrl: 'http://localhost:1717/OauthRedirect',
        });
      });
      it('Generates the package2AncestorIds scratch org property with ignoreAncestorIds no clientId with no connectedAppConsumerKey and orgName', async () => {
        expect(
          await generateScratchOrgInfo({
            hubOrg: await Org.create({ aliasOrUsername: testData.username }),
            scratchOrgInfoPayload: {
              orgName: 'MyOrgName',
              // @ts-expect-error - cannot assign undefined to string
              connectedAppConsumerKey: undefined,
            },
            nonamespace: false,
            ignoreAncestorIds: true,
          })
        ).to.deep.equal({
          orgName: 'MyOrgName',
          package2AncestorIds: '',
          connectedAppConsumerKey: 'PlatformCLI',
          connectedAppCallbackUrl: 'http://localhost:1717/OauthRedirect',
        });
      });
    });
  });

  describe('generateScratchOrgInfo no SfProjectJson', () => {
    const sandbox = sinon.createSandbox();
    beforeEach(() => {
      stubMethod(sandbox, Org, 'create').resolves(Org.prototype);
      stubMethod(sandbox, Org.prototype, 'getConnection').returns(Connection.prototype);
      stubMethod(sandbox, Connection.prototype, 'getAuthInfoFields').returns({
        clientId: '1234',
      });
      stubMethod(sandbox, SfProjectJson, 'create').rejects();
    });

    afterEach(() => {
      sandbox.restore();
    });

    after(() => {
      sandbox.restore();
    });
    it('Generates the package2AncestorIds scratch org property no SfProjectJson', async () => {
      expect(
        await generateScratchOrgInfo({
          hubOrg: await Org.create({}),
          scratchOrgInfoPayload: {} as ScratchOrgInfoPayload,
          nonamespace: false,
          ignoreAncestorIds: false,
        })
      ).to.deep.equal({
        orgName: 'Company',
        package2AncestorIds: '',
        connectedAppConsumerKey: '1234',
        connectedAppCallbackUrl: 'http://localhost:1717/OauthRedirect',
      });
    });
  });

  describe('SF_SCRATCH_SIGNUP_CONNECTED_APP env var', () => {
    const sandbox = sinon.createSandbox();
    beforeEach(() => {
      stubMethod(sandbox, Org, 'create').resolves(Org.prototype);
      stubMethod(sandbox, Org.prototype, 'getConnection').returns(Connection.prototype);
      stubMethod(sandbox, Connection.prototype, 'getAuthInfoFields').returns({
        clientId: 'eca-client-id',
      });
      stubMethod(sandbox, SfProjectJson, 'create').rejects();
    });

    afterEach(() => {
      delete process.env.SF_SCRATCH_SIGNUP_CONNECTED_APP;
      delete process.env.SF_SCRATCH_SIGNUP_CALLBACK_URL;
      sandbox.restore();
    });

    after(() => {
      sandbox.restore();
    });

    it('uses SF_SCRATCH_SIGNUP_CONNECTED_APP over hub clientId', async () => {
      process.env.SF_SCRATCH_SIGNUP_CONNECTED_APP = 'PlatformCLI';
      expect(
        await generateScratchOrgInfo({
          hubOrg: await Org.create({}),
          scratchOrgInfoPayload: {} as ScratchOrgInfoPayload,
          nonamespace: false,
          ignoreAncestorIds: false,
        })
      ).to.deep.equal({
        orgName: 'Company',
        package2AncestorIds: '',
        connectedAppConsumerKey: 'PlatformCLI',
        connectedAppCallbackUrl: 'http://localhost:1717/OauthRedirect',
      });
    });

    it('uses SF_SCRATCH_SIGNUP_CALLBACK_URL over default callback', async () => {
      process.env.SF_SCRATCH_SIGNUP_CALLBACK_URL = 'http://localhost:9999/OauthRedirect';
      expect(
        await generateScratchOrgInfo({
          hubOrg: await Org.create({}),
          scratchOrgInfoPayload: {} as ScratchOrgInfoPayload,
          nonamespace: false,
          ignoreAncestorIds: false,
        })
      ).to.deep.equal({
        orgName: 'Company',
        package2AncestorIds: '',
        connectedAppConsumerKey: 'eca-client-id',
        connectedAppCallbackUrl: 'http://localhost:9999/OauthRedirect',
      });
    });

    it('explicit --client-id flag takes priority over env var', async () => {
      process.env.SF_SCRATCH_SIGNUP_CONNECTED_APP = 'PlatformCLI';
      expect(
        await generateScratchOrgInfo({
          hubOrg: await Org.create({}),
          scratchOrgInfoPayload: {
            connectedAppConsumerKey: 'explicit-flag-value',
          } as ScratchOrgInfoPayload,
          nonamespace: false,
          ignoreAncestorIds: false,
        })
      ).to.deep.equal({
        orgName: 'Company',
        package2AncestorIds: '',
        connectedAppConsumerKey: 'explicit-flag-value',
        connectedAppCallbackUrl: 'http://localhost:1717/OauthRedirect',
      });
    });

    it('uses both env vars together for ECA workaround', async () => {
      process.env.SF_SCRATCH_SIGNUP_CONNECTED_APP = 'PlatformCLI';
      process.env.SF_SCRATCH_SIGNUP_CALLBACK_URL = 'http://localhost:1717/OauthRedirect';
      expect(
        await generateScratchOrgInfo({
          hubOrg: await Org.create({}),
          scratchOrgInfoPayload: {} as ScratchOrgInfoPayload,
          nonamespace: false,
          ignoreAncestorIds: false,
        })
      ).to.deep.equal({
        orgName: 'Company',
        package2AncestorIds: '',
        connectedAppConsumerKey: 'PlatformCLI',
        connectedAppCallbackUrl: 'http://localhost:1717/OauthRedirect',
      });
    });
  });

  describe('generateScratchOrgInfo with nonamespace', () => {
    const sandbox = sinon.createSandbox();
    beforeEach(() => {
      stubMethod(sandbox, Org, 'create').resolves(Org.prototype);
      stubMethod(sandbox, Org.prototype, 'getConnection').returns(Connection.prototype);
      stubMethod(sandbox, Connection.prototype, 'getAuthInfoFields').returns({
        clientId: '1234',
      });
      stubMethod(sandbox, SfProjectJson, 'create').returns(SfProjectJson.prototype);
      stubMethod(sandbox, SfProjectJson.prototype, 'get').withArgs('namespace').returns('my-namespace');
    });

    afterEach(() => {
      sandbox.restore();
    });

    after(() => {
      sandbox.restore();
    });
    it('calls generateScratchOrgInfo with nonamespace=false but SfProjectJson.get("namespace") returns a value', async () => {
      expect(
        await generateScratchOrgInfo({
          hubOrg: await Org.create({}),
          scratchOrgInfoPayload: {} as ScratchOrgInfoPayload,
          nonamespace: false,
          ignoreAncestorIds: false,
        })
      ).to.deep.equal({
        orgName: 'Company',
        namespace: 'my-namespace',
        package2AncestorIds: '',
        connectedAppConsumerKey: '1234',
        connectedAppCallbackUrl: 'http://localhost:1717/OauthRedirect',
      });
    });

    it('calls generateScratchOrgInfo with nonamespace=false with provided namespace and SfProjectJson.get("namespace") returns a value', async () => {
      expect(
        await generateScratchOrgInfo({
          hubOrg: await Org.create({}),
          scratchOrgInfoPayload: {
            namespace: 'this-namespace-should-win',
          } as ScratchOrgInfoPayload,
          nonamespace: false,
          ignoreAncestorIds: false,
        })
      ).to.deep.equal({
        orgName: 'Company',
        namespace: 'this-namespace-should-win',
        package2AncestorIds: '',
        connectedAppConsumerKey: '1234',
        connectedAppCallbackUrl: 'http://localhost:1717/OauthRedirect',
      });
    });

    it('calls generateScratchOrgInfo with nonamespace=true but a namespace is provided in payload', async () => {
      expect(
        await generateScratchOrgInfo({
          hubOrg: await Org.create({}),
          scratchOrgInfoPayload: {
            namespace: 'my-namespace',
          } as ScratchOrgInfoPayload,
          nonamespace: true,
          ignoreAncestorIds: false,
        })
      ).to.deep.equal({
        orgName: 'Company',
        package2AncestorIds: '',
        connectedAppConsumerKey: '1234',
        connectedAppCallbackUrl: 'http://localhost:1717/OauthRedirect',
      });
    });
  });

  describe('getScratchOrgInfoPayload', () => {
    const sandbox = sinon.createSandbox();

    afterEach(() => {
      sandbox.restore();
    });

    describe('shared basic file', () => {
      beforeEach(() => {
        stubMethod(sandbox, fs.promises, 'readFile')
          .withArgs('./my-file.json', 'utf8')
          .resolves('{ "features": "my-feature" }');
      });

      it('generates scratch org info payload with durationDays', async () => {
        expect(
          await getScratchOrgInfoPayload({
            durationDays: 1,
          })
        ).to.deep.equal({
          scratchOrgInfoPayload: {
            durationDays: 1,
          },
          ignoreAncestorIds: false,
          warnings: [],
        });
      });
      it('generates scratch org info payload with definitionjson', async () => {
        expect(
          await getScratchOrgInfoPayload({
            durationDays: 1,
            definitionjson: '{ "features": "my-feature" }',
          })
        ).to.deep.equal({
          scratchOrgInfoPayload: {
            durationDays: 1,
            features: 'my-feature',
          },
          ignoreAncestorIds: false,
          warnings: [],
        });
      });
      it('generates scratch org info payload with definitionfile', async () => {
        expect(
          await getScratchOrgInfoPayload({
            durationDays: 1,
            definitionfile: './my-file.json',
          })
        ).to.deep.equal({
          scratchOrgInfoPayload: {
            durationDays: 1,
            features: 'my-feature',
          },
          ignoreAncestorIds: false,
          warnings: [],
        });
      });
      it('generates scratch org info payload with durationDays and connectedAppConsumerKey', async () => {
        const connectedAppConsumerKey = '12345';
        expect(
          await getScratchOrgInfoPayload({
            durationDays: 1,
            connectedAppConsumerKey,
          })
        ).to.deep.equal({
          scratchOrgInfoPayload: {
            connectedAppConsumerKey,
            durationDays: 1,
          },
          ignoreAncestorIds: false,
          warnings: [],
        });
      });
      it('generates scratch org info payload with features', async () => {
        expect(
          await getScratchOrgInfoPayload({
            durationDays: 1,
            orgConfig: {
              features: 'my-feature1;my-feature-2',
            },
          })
        ).to.deep.equal({
          scratchOrgInfoPayload: {
            features: 'my-feature1;my-feature-2',
            durationDays: 1,
          },
          ignoreAncestorIds: false,
          warnings: [],
        });
      });
      it('generates scratch org info payload with features with comma', async () => {
        expect(
          await getScratchOrgInfoPayload({
            durationDays: 1,
            orgConfig: {
              features: 'my-feature1,my-feature-2',
            },
          })
        ).to.deep.equal({
          scratchOrgInfoPayload: {
            features: 'my-feature1;my-feature-2',
            durationDays: 1,
          },
          ignoreAncestorIds: false,
          warnings: [],
        });
      });
      it('generates scratch org info payload with features is an array', async () => {
        expect(
          await getScratchOrgInfoPayload({
            durationDays: 1,
            orgConfig: {
              features: ['my-feature1', 'my-feature-2'],
            },
          })
        ).to.deep.equal({
          scratchOrgInfoPayload: {
            features: 'my-feature1;my-feature-2',
            durationDays: 1,
          },
          ignoreAncestorIds: false,
          warnings: [],
        });
      });
      it('passes option verification snapshot', async () => {
        expect(
          await getScratchOrgInfoPayload({
            durationDays: 1,
            orgConfig: {
              snapshot: 1,
            },
          })
        ).to.deep.equal({
          scratchOrgInfoPayload: {
            hasSampleData: false,
            snapshot: 1,
            durationDays: 1,
          },
          ignoreAncestorIds: false,
          warnings: [],
        });
      });
      describe('configurationBundle', () => {
        const create = (orgConfig: Record<string, unknown>) => getScratchOrgInfoPayload({ durationDays: 1, orgConfig });
        const expectFailure = async (
          orgConfig: Record<string, unknown>,
          expectedName: string,
          expectedText?: string
        ) => {
          try {
            await create(orgConfig);
            expect.fail('expected getScratchOrgInfoPayload to throw');
          } catch (err) {
            expect((err as Error).name).to.equal(expectedName);
            if (expectedText) {
              expect((err as Error).message).to.include(expectedText);
            }
          }
        };

        it('accepts SSOT with developer edition', async () => {
          const { scratchOrgInfoPayload } = await create({ edition: 'developer', configurationBundle: 'SSOT' });
          expect(scratchOrgInfoPayload).to.include({ edition: 'developer', configurationBundle: 'SSOT' });
        });
        it('accepts SSOT with enterprise edition', async () => {
          const { scratchOrgInfoPayload } = await create({ edition: 'enterprise', configurationBundle: 'SSOT' });
          expect(scratchOrgInfoPayload).to.include({ edition: 'enterprise', configurationBundle: 'SSOT' });
        });
        it('is case-insensitive for the bundle and the edition, and sends the bundle in upper case', async () => {
          const { scratchOrgInfoPayload } = await create({ edition: 'Enterprise', configurationBundle: 'ssot' });
          expect(scratchOrgInfoPayload).to.include({ edition: 'Enterprise', configurationBundle: 'SSOT' });
        });
        it('accepts hasSampleData false', async () => {
          const { scratchOrgInfoPayload } = await create({
            edition: 'developer',
            configurationBundle: 'SSOT',
            hasSampleData: false,
          });
          expect(scratchOrgInfoPayload.configurationBundle).to.equal('SSOT');
        });
        it('does not affect requests without a bundle', async () => {
          const { scratchOrgInfoPayload } = await create({ edition: 'professional' });
          expect(scratchOrgInfoPayload).to.not.have.property('configurationBundle');
        });
        it('rejects an unknown bundle', async () => {
          await expectFailure(
            { edition: 'developer', configurationBundle: 'NOPE' },
            'UnsupportedConfigurationBundleError',
            'SSOT'
          );
        });
        it('rejects a non-string bundle', async () => {
          await expectFailure({ edition: 'developer', configurationBundle: 1 }, 'UnsupportedConfigurationBundleError');
        });
        it('rejects a bundle without an edition', async () => {
          await expectFailure({ configurationBundle: 'SSOT' }, 'ConfigurationBundleRequiresEditionError');
        });
        ['professional', 'group', 'partner developer'].forEach((edition) => {
          it(`rejects the ${edition} edition`, async () => {
            await expectFailure(
              { edition, configurationBundle: 'SSOT' },
              'UnsupportedConfigurationBundleEditionError',
              edition
            );
          });
        });
        it('rejects a non-string edition without a TypeError', async () => {
          await expectFailure(
            { edition: 1, configurationBundle: 'SSOT' },
            'UnsupportedConfigurationBundleEditionError',
            '1'
          );
        });
        it('rejects a snapshot with the same error whichever key comes first', async () => {
          await expectFailure(
            { edition: 'developer', configurationBundle: 'SSOT', snapshot: 'mySnap' },
            'ConfigurationBundleConflictError',
            'snapshot'
          );
          await expectFailure(
            { snapshot: 'mySnap', edition: 'developer', configurationBundle: 'SSOT' },
            'ConfigurationBundleConflictError',
            'snapshot'
          );
        });
        it('reports the snapshot conflict, not a missing edition, when the snapshot has no edition', async () => {
          await expectFailure(
            { configurationBundle: 'SSOT', snapshot: 'mySnap' },
            'ConfigurationBundleConflictError',
            'snapshot'
          );
          await expectFailure(
            { snapshot: 'mySnap', configurationBundle: 'SSOT' },
            'ConfigurationBundleConflictError',
            'snapshot'
          );
        });
        it('does not treat an undefined sourceOrg as a conflict', async () => {
          const { scratchOrgInfoPayload } = await create({
            edition: 'developer',
            configurationBundle: 'SSOT',
            sourceOrg: undefined,
          });
          expect(scratchOrgInfoPayload.configurationBundle).to.equal('SSOT');
        });
        it('rejects sourceOrg', async () => {
          await expectFailure(
            { edition: 'developer', configurationBundle: 'SSOT', sourceOrg: '00D000000000000' },
            'ConfigurationBundleConflictError',
            'sourceOrg'
          );
        });
        it('rejects template', async () => {
          await expectFailure(
            { edition: 'developer', configurationBundle: 'SSOT', template: 'x' },
            'ConfigurationBundleConflictError',
            'template'
          );
        });
        it('rejects hasSampleData true', async () => {
          await expectFailure(
            { edition: 'developer', configurationBundle: 'SSOT', hasSampleData: true },
            'ConfigurationBundleConflictError',
            'hasSampleData'
          );
        });
      });
      it('fails to read definitionfile', async () => {
        sandbox.restore();
        stubMethod(sandbox, fs.promises, 'readFile').withArgs('./my-file.json', 'utf8').rejects();
        try {
          await getScratchOrgInfoPayload({
            durationDays: 1,
            definitionfile: './my-file.json',
          });
        } catch (err) {
          expect(err).to.exist;
        }
      });
      describe('failures', () => {
        it('fails on option verification durationdays', async () => {
          try {
            await getScratchOrgInfoPayload({
              durationDays: 1,
              orgConfig: {
                durationdays: 1,
              },
            });
          } catch (err) {
            expect(err).to.exist;
          }
        });
        it('fails on option verification snapshot', async () => {
          try {
            await getScratchOrgInfoPayload({
              durationDays: 1,
              orgConfig: {
                snapshot: 1,
                orgPreferences: {
                  pref: 1,
                },
              },
            });
          } catch (err) {
            expect(err).to.exist;
          }
        });
        it('fails on deprecated orgConfig orgPreferences', async () => {
          try {
            await getScratchOrgInfoPayload({
              durationDays: 1,
              orgConfig: {
                orgPreferences: {},
              },
            });
          } catch (err) {
            expect(err).to.exist;
          }
        });
        it('fails on orgConfig uppercase props', async () => {
          try {
            await getScratchOrgInfoPayload({
              durationDays: 1,
              orgConfig: {
                MyProp: {},
              },
            });
          } catch (err) {
            expect(err).to.exist;
          }
        });
      });
    });

    describe('stub with other file contents', () => {
      it('fails to parsing definitionfile', async () => {
        sandbox.restore();
        stubMethod(sandbox, fs.promises, 'readFile').withArgs('./my-file.json', 'utf8').resolves('not-json');
        try {
          await getScratchOrgInfoPayload({
            durationDays: 1,
            definitionfile: './my-file.json',
          });
        } catch (err) {
          expect(err).to.exist;
        }
      });
      it('Remove $schema key if it exist', async () => {
        stubMethod(sandbox, fs.promises, 'readFile')
          .withArgs('./my-file.json', 'utf8')
          .resolves(
            '{ "$schema": "https://forcedotcom.github.io/schemas/project-scratch-def.json/project-scratch-def.schema.json" }'
          );
        expect(
          await getScratchOrgInfoPayload({
            durationDays: 1,
            definitionfile: './my-file.json',
          })
        ).to.deep.equal({
          scratchOrgInfoPayload: {
            durationDays: 1,
          },
          ignoreAncestorIds: false,
          warnings: [],
        });
      });
    });
  });
});
