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
import { deepStrictEqual, fail } from 'node:assert';
import fs from 'node:fs';
import { constants as fsConstants } from 'node:fs';
import { join as pathJoin } from 'node:path';
import { format } from 'node:util';
import { Duration, set } from '@salesforce/kit';
import { spyMethod, stubMethod } from '@salesforce/ts-sinon';
import { AnyJson, ensureJsonArray, ensureJsonMap, ensureString, JsonMap, Optional } from '@salesforce/ts-types';
import { assert, expect, config as chaiConfig } from 'chai';
import { OAuth2 } from '@jsforce/jsforce-node';
import { Transport } from '@jsforce/jsforce-node/lib/transport';
import { SinonSpy, SinonStub } from 'sinon';
import { Org, SandboxEvents, SandboxInfo, SandboxProcessObject, SandboxUserAuthResponse } from '../../../src/org/org';
import { AuthInfo } from '../../../src/org/authInfo';
import { DpopKey } from '../../../src/crypto/dpop';
import {} from '../../../src/org/connection';
import { Connection, SingleRecordQueryErrors } from '../../../src/org/connection';
import { Config } from '../../../src/config/config';
import { ConfigAggregator } from '../../../src/config/configAggregator';
import { ConfigFile } from '../../../src/config/configFile';
import { OrgUsersConfig } from '../../../src/config/orgUsersConfig';
import { Global } from '../../../src/global';
import { MockTestOrgData, shouldThrow, shouldThrowSync, TestContext } from '../../../src/testSetup';
import { MyDomainResolver } from '../../../src/status/myDomainResolver';
import { StateAggregator } from '../../../src/stateAggregator/stateAggregator';
import { OrgConfigProperties } from '../../../src/org/orgConfigProperties';
import { Messages } from '../../../src/messages';
import { SfError } from '../../../src/sfError';
import { Lifecycle } from '../../../src/lifecycleEvents';
import * as fileLocking from '../../../src/util/fileLocking';
/* eslint-disable no-await-in-loop */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */

chaiConfig.truncateThreshold = 0;
Messages.importMessagesDirectory(__dirname);
const messages = Messages.loadMessages('@salesforce/core', 'org');

describe('Org Tests', () => {
  const $$ = new TestContext();
  let testData: MockTestOrgData;
  let createOrgViaAuthInfo: (username?: string, org?: MockTestOrgData) => Promise<Org>;

  beforeEach(async () => {
    testData = new MockTestOrgData();

    $$.setConfigStubContents('AuthInfoConfig', { contents: await testData.getConfig() });
    $$.SANDBOX.stub(MyDomainResolver.prototype, 'resolve').resolves('1.1.1.1');

    stubMethod($$.SANDBOX, Connection.prototype, 'useLatestApiVersion').returns(Promise.resolve());

    createOrgViaAuthInfo = async (username = testData.username, org?: MockTestOrgData) => {
      const existing = $$.getConfigStubContents('AuthInfoConfig') ?? {};
      const updated = org ?? (await testData.getConfig());

      $$.setConfigStubContents('AuthInfoConfig', { contents: Object.assign(existing, updated) });
      return Org.create({
        connection: await Connection.create({
          authInfo: await AuthInfo.create({ username }),
        }),
      });
    };
  });

  describe('api version', () => {
    it('uses latest api version when undefined', async () => {
      const org = await Org.create({ aliasOrUsername: testData.username });
      expect(org.getConnection().getApiVersion()).to.equal('50.0');
    });
    it('uses specified api version if offered', async () => {
      const org = await Org.create({ aliasOrUsername: testData.username });
      expect(org.getConnection('53.0').getApiVersion()).to.equal('53.0');
    });
    it('handles bad data', async () => {
      const org = await Org.create({ aliasOrUsername: testData.username });
      try {
        shouldThrowSync(() => org.getConnection('bad'));
      } catch (err) {
        // validation rules are tested other places, not going to duplicate here
      }
    });
  });

  describe('fields', () => {
    it('getField should get authinfo fields', async () => {
      const org = await Org.create({ aliasOrUsername: testData.username });
      expect(org.getField(Org.Fields.ORG_ID)).to.eq(testData.orgId);
    });

    it('getField should get org properties', async () => {
      const org = await Org.create({ aliasOrUsername: testData.username });
      expect(org.getField(Org.Fields.STATUS)).to.eq('UNKNOWN');
    });

    it('getFields should get a bunch of fields', async () => {
      const org = await Org.create({ aliasOrUsername: testData.username });
      expect(org.getFields([Org.Fields.ORG_ID, Org.Fields.STATUS])).to.deep.eq({
        orgId: testData.orgId,
        status: 'UNKNOWN',
      });
    });
  });

  describe('updateLocalInformation', () => {
    it('should persist orgEdition from Organization.OrganizationType', async () => {
      const org = await Org.create({ aliasOrUsername: testData.username });
      stubMethod($$.SANDBOX, Connection.prototype, 'singleRecordQuery').resolves({
        Name: 'My Org',
        InstanceName: 'cs42',
        IsSandbox: false,
        TrialExpirationDate: null,
        NamespacePrefix: null,
        OrganizationType: 'Developer Edition',
      });
      const result = await org.updateLocalInformation();
      expect(result).to.have.property('orgEdition', 'Developer Edition');
      expect(result).to.have.property('name', 'My Org');
      expect(result).to.have.property('instanceName', 'cs42');
    });
  });

  describe('org:create', () => {
    it('should create an org from a username', async () => {
      const org = await Org.create({ aliasOrUsername: testData.username });
      expect(org.getUsername()).to.eq(testData.username);
    });

    it('should create an org from an alias', async () => {
      const config = await testData.getConfig();
      delete config.username;
      const alias = 'foo';
      $$.setConfigStubContents('AuthInfoConfig', { contents: config });
      $$.stubAliases({ [alias]: testData.username });
      const org = await Org.create({ aliasOrUsername: alias });
      expect(org.getUsername()).to.eq(testData.username);
    });

    it('should create an org from the target-org username', async () => {
      const config = await Config.create(Config.getDefaultOptions(true));
      config.set(OrgConfigProperties.TARGET_ORG, testData.username);
      await config.write();

      const configAggregator = await ConfigAggregator.create();

      const org: Org = await Org.create({ aggregator: configAggregator });
      expect(org.getUsername()).to.eq(testData.username);
    });

    it('should create a default devhub org', async () => {
      const config = await Config.create(Config.getDefaultOptions(true));
      config.set(OrgConfigProperties.TARGET_DEV_HUB, testData.username);
      await config.write();

      const configAggregator = await ConfigAggregator.create();

      const org = await Org.create({
        aggregator: configAggregator,
        isDevHub: true,
      });
      expect(org.getUsername()).to.eq(testData.username);
    });

    it('should expose getUsername', async () => {
      const org = await Org.create({ aliasOrUsername: testData.username });
      expect(org.getUsername()).to.eq(testData.username);
    });

    it('should expose getOrgId', async () => {
      const org = await Org.create({ aliasOrUsername: testData.username });
      expect(org.getOrgId()).to.eq(testData.orgId);
    });
  });

  describe('retrieveMaxApiVersion', () => {
    it('no username', async () => {
      $$.SANDBOXES.CONNECTION.restore();
      stubMethod($$.SANDBOXES.CONNECTION, Connection.prototype, 'request').callsFake(() =>
        Promise.resolve([{ version: '89.0' }, { version: '90.0' }, { version: '88.0' }])
      );
      const org: Org = await Org.create({
        connection: await Connection.create({
          authInfo: await AuthInfo.create({ username: testData.username }),
          connectionOptions: {
            instanceUrl: 'https://orgTest.instanceUrl',
          },
        }),
      });
      const apiVersion = await org.retrieveMaxApiVersion();
      expect(apiVersion).to.equal('90.0');
    });
  });

  describe('getMetadataUIURL', () => {
    let org: Org;
    let instanceUrl: string;
    let singleRecordQueryStub: sinon.SinonStub;
    let getFrontDoorUrlStub: sinon.SinonStub;

    beforeEach(async () => {
      org = await createOrgViaAuthInfo();
      instanceUrl = org.getField<string>(Org.Fields.INSTANCE_URL);
      singleRecordQueryStub = stubMethod($$.SANDBOX, Connection.prototype, 'singleRecordQuery');
      // NOTE:
      // `org.getFrontDoorUrl(redirectURI)` will get the redirectURI param as the `startURL` param in the URL returned from the API:
      // https://mydomainname.my.salesforce.com/secur/frontdoor.jsp?otp=*****&startURL=lightning%2Fsetup%2FManageUsers%2Fhome&cshc=x000001X7tNx0000006GpL
      //
      // for testing purposes we always return the instance URL (no URL param) so it's easy to assert.
      // Each unit tests ensures that it passes the right redirectURI param  (getFrontDoorUrlStub first call param).
      getFrontDoorUrlStub = stubMethod($$.SANDBOX, org, 'getFrontDoorUrl').resolves(instanceUrl);
    });

    it('should generate correct URL for Bot metadata type', async () => {
      const botId = '0Mwxx0000004C92';
      const filePath = '/path/to/TestBot.bot-meta.xml';
      singleRecordQueryStub.resolves({ Id: botId });

      const result = await org.getMetadataUIURL('Bot', filePath);

      expect(singleRecordQueryStub.calledOnce).to.be.true;
      expect(singleRecordQueryStub.firstCall.args[0]).to.equal(
        "SELECT id FROM BotDefinition WHERE DeveloperName='TestBot'"
      );
      expect(getFrontDoorUrlStub.calledOnce).to.be.true;
      expect(getFrontDoorUrlStub.firstCall.args[0]).to.equal(
        `/AiCopilot/copilotStudio.app#/copilot/builder?copilotId=${botId}`
      );
      expect(result).to.equal(instanceUrl);
    });

    it('should generate correct URL for ApexPage metadata type', async () => {
      const filePath = '/path/to/TestPage.page-meta.xml';

      const result = await org.getMetadataUIURL('ApexPage', filePath);

      expect(singleRecordQueryStub.called).to.be.false;
      expect(getFrontDoorUrlStub.calledOnce).to.be.true;
      expect(getFrontDoorUrlStub.firstCall.args[0]).to.equal('/apex/TestPage');
      expect(result).to.equal(instanceUrl);
    });

    it('should generate correct URL for ApexPage with .page extension', async () => {
      const filePath = '/path/to/TestPage.page';

      const result = await org.getMetadataUIURL('ApexPage', filePath);

      expect(singleRecordQueryStub.called).to.be.false;
      expect(getFrontDoorUrlStub.calledOnce).to.be.true;
      expect(getFrontDoorUrlStub.firstCall.args[0]).to.equal('/apex/TestPage');
      expect(result).to.equal(instanceUrl);
    });

    it('should generate correct URL for Flow metadata type', async () => {
      const flowId = '301xx0000004C92';
      const filePath = '/path/to/TestFlow.flow-meta.xml';
      singleRecordQueryStub.resolves({ DurableId: flowId });

      const result = await org.getMetadataUIURL('Flow', filePath);

      expect(singleRecordQueryStub.calledOnce).to.be.true;
      expect(singleRecordQueryStub.firstCall.args[0]).to.equal(
        "SELECT DurableId FROM FlowVersionView WHERE FlowDefinitionView.ApiName = 'TestFlow' ORDER BY VersionNumber DESC LIMIT 1"
      );
      expect(getFrontDoorUrlStub.calledOnce).to.be.true;
      expect(getFrontDoorUrlStub.firstCall.args[0]).to.equal(
        `/builder_platform_interaction/flowBuilder.app?flowId=${flowId}`
      );
      expect(result).to.equal(instanceUrl);
    });

    it('should throw error when Flow ID is not found', async () => {
      const filePath = '/path/to/NonExistentFlow.flow-meta.xml';
      singleRecordQueryStub.rejects(new Error('No records found'));

      try {
        await org.getMetadataUIURL('Flow', filePath);
        fail('Expected error to be thrown');
      } catch (error) {
        expect(error).to.be.instanceOf(SfError);
        expect((error as SfError).name).to.equal('FlowIdNotFoundError');
      }
    });

    it('should generate correct URL for FlexiPage metadata type', async () => {
      const flexiPageId = '0M0xx0000004C92';
      const filePath = '/path/to/TestFlexiPage.flexipage-meta.xml';
      singleRecordQueryStub.resolves({ Id: flexiPageId });

      const result = await org.getMetadataUIURL('FlexiPage', filePath);

      expect(singleRecordQueryStub.calledOnce).to.be.true;
      expect(singleRecordQueryStub.firstCall.args[0]).to.equal(
        "SELECT id FROM flexipage WHERE DeveloperName='TestFlexiPage'"
      );
      expect(singleRecordQueryStub.firstCall.args[1]).to.deep.equal({ tooling: true });
      expect(getFrontDoorUrlStub.calledOnce).to.be.true;
      expect(getFrontDoorUrlStub.firstCall.args[0]).to.equal(`/visualEditor/appBuilder.app?pageId=${flexiPageId}`);
      expect(result).to.equal(instanceUrl);
    });

    it('should generate correct URL for CustomObject metadata type', async () => {
      const customObjectId = '01Ixx0000004C92';
      const filePath = '/path/to/TestObject__c.object-meta.xml';
      singleRecordQueryStub.resolves({ Id: customObjectId });

      const result = await org.getMetadataUIURL('CustomObject', filePath);

      expect(singleRecordQueryStub.calledOnce).to.be.true;
      expect(singleRecordQueryStub.firstCall.args[0]).to.equal(
        "SELECT Id FROM CustomObject WHERE DeveloperName = 'TestObject'"
      );
      expect(singleRecordQueryStub.firstCall.args[1]).to.deep.equal({ tooling: true });
      expect(getFrontDoorUrlStub.calledOnce).to.be.true;
      expect(getFrontDoorUrlStub.firstCall.args[0]).to.equal(
        `lightning/setup/ObjectManager/${customObjectId}/Details/view`
      );
      expect(result).to.equal(instanceUrl);
    });

    it('should throw error when CustomObject ID is not found', async () => {
      const filePath = '/path/to/NonExistentObject__c.object-meta.xml';
      singleRecordQueryStub.rejects(new Error('No records found'));

      try {
        await org.getMetadataUIURL('CustomObject', filePath);
        fail('Expected error to be thrown');
      } catch (error) {
        expect(error).to.be.instanceOf(SfError);
        expect((error as SfError).name).to.equal('CustomObjectIdNotFoundError');
      }
    });

    it('should generate correct URL for ApexClass metadata type', async () => {
      const apexClassId = '01pxx0000004C92';
      const filePath = '/path/to/TestApexClass.cls';
      singleRecordQueryStub.resolves({ Id: apexClassId });

      const result = await org.getMetadataUIURL('ApexClass', filePath);

      expect(singleRecordQueryStub.calledOnce).to.be.true;
      expect(singleRecordQueryStub.firstCall.args[0]).to.equal("SELECT Id FROM ApexClass WHERE Name = 'TestApexClass'");
      expect(singleRecordQueryStub.firstCall.args[1]).to.deep.equal({ tooling: true });
      expect(getFrontDoorUrlStub.calledOnce).to.be.true;
      expect(getFrontDoorUrlStub.firstCall.args[0]).to.equal(
        `lightning/setup/ApexClasses/page?address=%2F${apexClassId}`
      );
      expect(result).to.equal(instanceUrl);
    });

    it('should throw error when ApexClass ID is not found', async () => {
      const filePath = '/path/to/NonExistentClass.cls';
      singleRecordQueryStub.rejects(new Error('No records found'));

      try {
        await org.getMetadataUIURL('ApexClass', filePath);
        fail('Expected error to be thrown');
      } catch (error) {
        expect(error).to.be.instanceOf(SfError);
        expect((error as SfError).name).to.equal('ApexClassIdNotFoundError');
      }
    });

    it('should generate default URL for unknown metadata type', async () => {
      const filePath = '/path/to/UnknownType.unknown';

      const result = await org.getMetadataUIURL('UnknownType', filePath);

      expect(singleRecordQueryStub.called).to.be.false;
      expect(getFrontDoorUrlStub.calledOnce).to.be.true;
      expect(getFrontDoorUrlStub.firstCall.args[0]).to.equal('/lightning/setup/FlexiPageList/home');
      expect(result).to.equal(instanceUrl);
    });
  });

  describe('cleanLocalOrgData', () => {
    describe('mock remove', () => {
      let removeStub: sinon.SinonStub;
      beforeEach(() => {
        removeStub = stubMethod($$.SANDBOX, fs.promises, 'rmdir').resolves();
      });

      it('no org data path', async () => {
        const org = await createOrgViaAuthInfo();

        expect(removeStub.callCount).to.be.equal(0);
        await org.cleanLocalOrgData();
        expect(removeStub.callCount).to.be.equal(1);
      });
    });

    it('InvalidProjectWorkspaceError', async () => {
      let invalidProjectWorkspaceError = false;
      stubMethod($$.SANDBOX, Org.prototype, 'getLocalDataDir').callsFake(() => {
        invalidProjectWorkspaceError = true;
        const error = new Error();
        error.name = 'InvalidProjectWorkspaceError';
        throw error;
      });

      const org = await createOrgViaAuthInfo();
      await org.cleanLocalOrgData('INVALID_PATH');
      expect(invalidProjectWorkspaceError).to.be.true;
    });

    it('Random Error', async () => {
      stubMethod($$.SANDBOX, Org.prototype, 'getLocalDataDir').callsFake(() => {
        const error = new Error();
        error.name = 'UnknownError';
        throw error;
      });

      try {
        const org = await createOrgViaAuthInfo();
        await shouldThrow(org.cleanLocalOrgData('INVALID_PATH'));
      } catch (e) {
        expect(e).to.have.property('name', 'UnknownError');
      }
    });
  });

  describe('remove', () => {
    describe('delete', () => {
      describe('scratch org', () => {
        it('should throw error when attempting to delete devhub org', async () => {
          const org = await createOrgViaAuthInfo();
          const dev = await createOrgViaAuthInfo();

          try {
            await shouldThrow(org.deleteFrom(dev));
          } catch (e) {
            expect((e as Error).message).to.contain('The Dev Hub org cannot be deleted.');
          }
        });

        it('should delete the org from the DevHub org', async () => {
          const dev = await createOrgViaAuthInfo(testData.username);
          const orgTestData = new MockTestOrgData();
          const org = await createOrgViaAuthInfo(orgTestData.username, orgTestData);

          const devHubQuery = stubMethod($$.SANDBOX, Connection.prototype, 'singleRecordQuery').resolves({
            Id: orgTestData.orgId,
          });
          const devHubDelete = stubMethod($$.SANDBOX, Org.prototype, 'destroyScratchOrg').resolves();
          const removeSpy = stubMethod($$.SANDBOX, org, 'remove');

          await org.deleteFrom(dev);

          expect(devHubQuery.calledOnce).to.be.true;
          expect(devHubQuery.firstCall.args[0]).to.equal(
            `SELECT Id FROM ActiveScratchOrg WHERE SignupUsername='${orgTestData.username}'`
          );

          expect(devHubDelete.calledOnce).to.be.true;
          expect(devHubDelete.firstCall.args[1]).to.equal(orgTestData.orgId);
          expect(removeSpy.calledOnce).to.be.true;
        });

        it('should delete the source tracking files', async () => {
          const dev = await createOrgViaAuthInfo(testData.username);
          const orgTestData = new MockTestOrgData();
          const org = await createOrgViaAuthInfo(orgTestData.username, orgTestData);
          const fsSpy = $$.SANDBOX.stub(fs.promises, 'rm');

          const devHubQuery = stubMethod($$.SANDBOX, Connection.prototype, 'singleRecordQuery').resolves({
            Id: orgTestData.orgId,
          });
          const devHubDelete = stubMethod($$.SANDBOX, Org.prototype, 'destroyScratchOrg').resolves();

          await org.deleteFrom(dev);

          expect(devHubQuery.calledOnce).to.be.true;
          expect(devHubQuery.firstCall.args[0]).to.equal(
            `SELECT Id FROM ActiveScratchOrg WHERE SignupUsername='${orgTestData.username}'`
          );

          expect(devHubDelete.calledOnce).to.be.true;
          expect(devHubDelete.firstCall.args[1]).to.equal(orgTestData.orgId);
          expect(fsSpy.callCount).to.equal(1);
          expect(fsSpy.firstCall.args[0]).to.include(pathJoin('orgs', org.getOrgId()));
        });

        it('should not throw when attempting to delete the source tracking files', async () => {
          const dev = await createOrgViaAuthInfo(testData.username);
          const orgTestData = new MockTestOrgData();
          const org = await createOrgViaAuthInfo(orgTestData.username, orgTestData);
          const fsSpy = $$.SANDBOX.stub(fs.promises, 'rm').throws('error');

          const devHubQuery = stubMethod($$.SANDBOX, Connection.prototype, 'singleRecordQuery').resolves({
            Id: orgTestData.orgId,
          });
          const devHubDelete = stubMethod($$.SANDBOX, Org.prototype, 'destroyScratchOrg').resolves();

          await org.deleteFrom(dev);

          expect(devHubQuery.calledOnce).to.be.true;
          expect(devHubQuery.firstCall.args[0]).to.equal(
            `SELECT Id FROM ActiveScratchOrg WHERE SignupUsername='${orgTestData.username}'`
          );

          expect(devHubDelete.calledOnce).to.be.true;
          expect(devHubDelete.firstCall.args[1]).to.equal(orgTestData.orgId);
          expect(fsSpy.callCount).to.equal(1);
          expect(fsSpy.firstCall.args[0]).to.include(pathJoin('orgs', org.getOrgId()));
        });

        it('should handle INVALID_TYPE or INSUFFICIENT_ACCESS_OR_READONLY errors', async () => {
          const dev = await createOrgViaAuthInfo();

          const orgTestData = new MockTestOrgData();
          const org = await createOrgViaAuthInfo(orgTestData.username, orgTestData);

          const e = new Error('test error');
          e.name = 'INVALID_TYPE';

          stubMethod($$.SANDBOX, Connection.prototype, 'singleRecordQuery').throws(e);

          try {
            await shouldThrow(org.deleteFrom(dev));
          } catch (err) {
            expect((err as Error).message).to.contain(
              'You do not have the appropriate permissions to delete a scratch org. Please contact your Salesforce admin.'
            );
          }
        });

        it('should unset the alias and any configs', async () => {
          const dev = await createOrgViaAuthInfo(testData.username);
          const configAgg = await ConfigAggregator.create();

          const orgTestData = new MockTestOrgData();
          const org = await createOrgViaAuthInfo(orgTestData.username, orgTestData);
          const username = ensureString(org.getUsername());
          $$.setConfigStubContents('Config', { contents: { [OrgConfigProperties.TARGET_ORG]: username } });

          await configAgg.reload();
          const stateAggregator = await StateAggregator.getInstance();

          expect(configAgg.getConfig()['target-org']).to.equal(username);

          await stateAggregator.aliases.setAndSave('deleteThisAlias', username);
          expect(stateAggregator.aliases.getUsername('deleteThisAlias')).to.equal(username);

          const devHubQuery = stubMethod($$.SANDBOX, Connection.prototype, 'singleRecordQuery').resolves({
            Id: orgTestData.orgId,
          });
          const devHubDelete = stubMethod($$.SANDBOX, Org.prototype, 'destroyScratchOrg').resolves();
          $$.SANDBOX.stub(org, 'getDevHubOrg').resolves(dev);

          await org.delete();
          expect(configAgg.getConfig()['target-org']).to.equal(undefined);

          expect(stateAggregator.aliases.get(username)).to.be.null;
          expect(devHubQuery.calledOnce).to.be.true;
          expect(devHubQuery.firstCall.args[0]).to.equal(
            `SELECT Id FROM ActiveScratchOrg WHERE SignupUsername='${orgTestData.username}'`
          );

          expect(devHubDelete.calledOnce).to.be.true;
          expect(devHubDelete.firstCall.args[1]).to.equal(orgTestData.orgId);
        });

        it('should handle SingleRecordQueryErrors.NoRecords errors', async () => {
          const dev = await createOrgViaAuthInfo();

          const orgTestData = new MockTestOrgData();
          const org = await createOrgViaAuthInfo(orgTestData.username, orgTestData);

          const e = new Error('test error');
          e.name = SingleRecordQueryErrors.NoRecords;

          stubMethod($$.SANDBOX, Connection.prototype, 'singleRecordQuery').throws(e);

          try {
            await shouldThrow(org.deleteFrom(dev));
          } catch (err) {
            expect((err as Error).message).to.contain('Attempting to delete an expired or deleted org');
          }
        });
      });

      describe('sandbox', () => {
        it('should calculate sandbox name from orgId after first query throws', async () => {
          const prodTestData = new MockTestOrgData('1234', { username: 'admin@production.org' });
          const prod = await createOrgViaAuthInfo(prodTestData.username);

          const orgTestData = new MockTestOrgData('4321', { username: 'admin@production.org.dev1' });
          const org = await createOrgViaAuthInfo(orgTestData.username);
          stubMethod($$.SANDBOX, org, 'getSandboxConfig').resolves({ sandboxName: 'foo' });
          const prodQuerySpy = stubMethod($$.SANDBOX, org, 'queryProduction')
            .onFirstCall()
            .throws('abc')
            .onSecondCall()
            .resolves({
              SandboxInfoId: orgTestData.orgId,
            });
          stubMethod($$.SANDBOX, org, 'isSandbox').resolves(true);
          const prodDelete = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'delete').resolves({ success: true });
          const removeSpy = stubMethod($$.SANDBOX, org, 'remove');
          stubMethod($$.SANDBOX, org, 'getOrgId').returns(orgTestData.orgId);

          await org.deleteFrom(prod);

          expect(prodQuerySpy.calledTwice).to.be.true;
          expect(prodDelete.calledOnce).to.be.true;
          expect(prodDelete.firstCall.args).to.deep.equal(['SandboxInfo', orgTestData.orgId]);
          expect(removeSpy.calledOnce).to.be.true;
        });

        it('should calculate and locate sandbox from trimTo15 orgId', async () => {
          const prodTestData = new MockTestOrgData();
          const prod = await createOrgViaAuthInfo(prodTestData.username);

          const orgTestData = new MockTestOrgData('0GR4p000000U8CBGA0');
          const org = await createOrgViaAuthInfo(orgTestData.username);

          stubMethod($$.SANDBOX, org, 'isSandbox').resolves(true);
          const prodQuerySpy = stubMethod($$.SANDBOX, prod.getConnection(), 'singleRecordQuery').resolves({
            SandboxInfoId: orgTestData.orgId,
          });
          const prodDelete = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'delete').resolves({ success: true });
          const removeSpy = stubMethod($$.SANDBOX, org, 'remove');
          stubMethod($$.SANDBOX, org, 'getOrgId').returns(orgTestData.orgId);

          await org.deleteFrom(prod);

          expect(prodQuerySpy.calledOnce).to.be.true;
          expect(prodQuerySpy.firstCall.args[0]).to.equal(
            "SELECT SandboxInfoId FROM SandboxProcess WHERE SandboxOrganization ='0GR4p000000U8CB' AND Status NOT IN ('D', 'E')"
          );
          expect(prodDelete.calledOnce).to.be.true;
          expect(prodDelete.firstCall.args).to.deep.equal(['SandboxInfo', orgTestData.orgId]);
          expect(removeSpy.calledOnce).to.be.true;
        });
      });
    });

    it('should remove all assets associated with the org', async () => {
      $$.SANDBOX.stub(fileLocking, 'lockInit').resolves({
        writeAndUnlock: fileLocking.asyncNoop,
        unlock: fileLocking.asyncNoop,
      });
      const org = await createOrgViaAuthInfo();

      const deletedPaths: string[] = [];
      stubMethod($$.SANDBOX, ConfigFile.prototype, 'unlink').callsFake(function (this: ConfigFile<ConfigFile.Options>) {
        deletedPaths.push(this.getPath());
        return Promise.resolve({});
      });

      stubMethod($$.SANDBOX, fs, 'rmdir').resolves();
      stubMethod($$.SANDBOX, ConfigFile.prototype, 'exists').resolves(true);

      await org.remove();

      expect(deletedPaths).includes(
        pathJoin(await $$.globalPathRetriever($$.id), Global.SFDX_STATE_FOLDER, `${testData.orgId}.json`)
      );
    });

    it('should not fail when no scratch org has been written', async () => {
      $$.SANDBOX.stub(fileLocking, 'lockInit').resolves({
        writeAndUnlock: fileLocking.asyncNoop,
        unlock: fileLocking.asyncNoop,
      });
      const org = await createOrgViaAuthInfo();

      const error: Error = new Error();
      set(error, 'code', 'ENOENT');

      stubMethod($$.SANDBOX, ConfigFile.prototype, 'unlink').rejects(error);
      stubMethod($$.SANDBOX, fs, 'rmdir').rejects(error);

      try {
        await org.remove();
      } catch (e) {
        assert.fail('Removes should throw and error when removing an orgConfig');
      }
    });

    it('should remove config setting', async () => {
      stubMethod($$.SANDBOX, ConfigFile.prototype, 'exists').callsFake(async function (): Promise<boolean> {
        // @ts-expect-error this is any
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call
        const result: boolean = this.path?.endsWith(`${testData.orgId}.json`) as boolean;
        return result;
      });

      stubMethod($$.SANDBOX, fs.promises, 'unlink').resolves();

      const configAggregator = await ConfigAggregator.create();
      const org = await Org.create({
        connection: await Connection.create({
          authInfo: await AuthInfo.create({ username: testData.username }),
        }),
        aggregator: configAggregator,
      });

      const config = await Config.create(Config.getDefaultOptions(true));
      config.set(OrgConfigProperties.TARGET_ORG, testData.username);
      await config.write();

      await configAggregator.reload();
      expect(configAggregator.getInfo(OrgConfigProperties.TARGET_ORG)).has.property('value', testData.username);

      await org.remove();
      await configAggregator.reload();

      const targetOrg = configAggregator.getInfo(OrgConfigProperties.TARGET_ORG);
      expect(targetOrg.value).eq(undefined);
    });

    it('should remove the alias', async () => {
      stubMethod($$.SANDBOX, ConfigFile.prototype, 'exists').callsFake(async function (): Promise<boolean> {
        // @ts-expect-error - this is any
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call
        const result: boolean = this.path?.endsWith(`${testData.orgId}.json`) as boolean;
        return result;
      });

      stubMethod($$.SANDBOX, fs.promises, 'unlink').resolves();

      const org = await createOrgViaAuthInfo();

      const stateAggregator = await StateAggregator.getInstance();
      await stateAggregator.aliases.setAndSave('foo', testData.username);

      const user = stateAggregator.aliases.getUsername('foo');
      expect(user).eq(testData.username);

      await org.remove();

      const alias = stateAggregator.aliases.get('foo');
      expect(alias).eq(null);
    });

    it('should not fail when no sandboxOrgConfig', async () => {
      $$.SANDBOX.stub(fileLocking, 'lockInit').resolves({
        writeAndUnlock: fileLocking.asyncNoop,
        unlock: fileLocking.asyncNoop,
      });
      const org = await createOrgViaAuthInfo();

      const deletedPaths: string[] = [];
      stubMethod($$.SANDBOX, ConfigFile.prototype, 'unlink').callsFake(function (this: ConfigFile<ConfigFile.Options>) {
        deletedPaths.push(this.getPath());
        return Promise.resolve({});
      });

      stubMethod($$.SANDBOX, fs, 'rmdir').resolves();

      await org.remove();

      expect(deletedPaths).not.includes(
        pathJoin(await $$.globalPathRetriever($$.id), Global.SFDX_STATE_FOLDER, `${testData.orgId}.sandbox.json`)
      );
    });
  });

  describe('with multiple scratch org users', () => {
    let orgs: Org[];
    beforeEach(async () => {
      orgs = [];

      const orgIdUser = 'p.venkman@gb.org';
      const addedUser = 'winston@gb.org';
      const accessTokenUser = 'ltully@gb.org';

      const users = [
        new MockTestOrgData().createUser(orgIdUser),
        new MockTestOrgData().createUser(addedUser),
        new MockTestOrgData().createUser(accessTokenUser),
      ];

      $$.SANDBOXES.CONFIG.restore();
      const uniqDirForTestRun = $$.uniqid();
      stubMethod($$.SANDBOX, ConfigFile, 'resolveRootFolderSync').callsFake((isGlobal: boolean) =>
        $$.rootPathRetrieverSync(isGlobal, uniqDirForTestRun)
      );

      let userAuthResponse: AnyJson = null;
      stubMethod($$.SANDBOX, OAuth2.prototype, '_postParams').callsFake(() => Promise.resolve(userAuthResponse));

      let responseBody: AnyJson = null;
      stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').callsFake(() => Promise.resolve(responseBody));

      stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);

      for (const user of users) {
        userAuthResponse = {
          // eslint-disable-next-line camelcase
          access_token: user.accessToken,
          // eslint-disable-next-line camelcase
          instance_url: user.instanceUrl,
          id: user.testId,
          // eslint-disable-next-line camelcase
          refresh_token: user.refreshToken,
        };

        responseBody = {
          body: JSON.stringify({ Username: user.username, OrgId: user.orgId }),
        };
        const oauth2Options = {
          authCode: 'test',
          clientSecret: user.clientSecret,
          loginUrl: user.loginUrl,
          redirectUri: user.redirectUri,
        };
        const authInfo = await AuthInfo.create({
          username: user.username,
          oauth2Options,
        });
        await authInfo.save({ orgId: user.orgId });

        const configAggregator: ConfigAggregator = await ConfigAggregator.create();

        const org: Org = await Org.create({
          connection: await Connection.create({
            authInfo,
          }),
          aggregator: configAggregator,
        });

        orgs.push(org);
      }

      await orgs[0].addUsername(await AuthInfo.create({ username: orgs[1].getUsername() }));
    });

    it('should validate expected files', async () => {
      const user0Config = await orgs[0].retrieveOrgUsersConfig();
      const user1Config = await orgs[1].retrieveOrgUsersConfig();

      expect(await user0Config.access(fsConstants.R_OK)).to.be.true;
      expect(await user1Config.access(fsConstants.R_OK)).to.be.false;
    });

    it('should remove aliases and config settings', async () => {
      const config = await Config.create(Config.getDefaultOptions(true));

      const org0Username = orgs[0].getUsername();
      config.set(OrgConfigProperties.TARGET_ORG, ensureString(org0Username));
      await config.write();

      expect(await config.exists()).to.be.true;

      const configAggregator = await orgs[0].getConfigAggregator().reload();
      const info = configAggregator.getInfo(OrgConfigProperties.TARGET_ORG);
      expect(info).has.property('value', org0Username);

      const org1Username = orgs[1].getUsername();
      assert(org1Username);
      const stateAggregator = await StateAggregator.getInstance();
      await stateAggregator.aliases.setAndSave('foo', org1Username);
      const user = stateAggregator.aliases.getUsername('foo');
      expect(user).eq(org1Username);

      await orgs[0].remove();

      await configAggregator.reload();
      expect(configAggregator.getInfo(OrgConfigProperties.TARGET_ORG)).has.property('value', undefined);

      // @ts-expect-error: user is nullable
      const alias = stateAggregator.aliases.get(user);
      expect(alias).eq(null);
    });

    it('should not try to delete auth files when deleting an org via access token', async () => {
      await orgs[2].remove();

      const user0Config: OrgUsersConfig = await orgs[0].retrieveOrgUsersConfig();
      const user1Config: OrgUsersConfig = await orgs[1].retrieveOrgUsersConfig();

      expect(await user0Config.access(fsConstants.R_OK)).to.be.true;
      expect(await user1Config.access(fsConstants.R_OK)).to.be.false;
    });
  });

  describe('checkScratchOrg', () => {
    let returnResult: JsonMap | string;
    let org: Org;
    let connection: Connection;
    beforeEach(async () => {
      stubMethod($$.SANDBOX, Connection.prototype, 'query').callsFake(async () => {
        if (returnResult === 'throw') {
          const error = new Error();
          error.name = 'INVALID_TYPE';
          throw error;
        }
        return returnResult;
      });

      const devHub = 'foo@devhub.com';
      const devHubConfig = new MockTestOrgData();
      devHubConfig.username = devHub;

      await $$.stubAuths(testData, devHubConfig);

      const configAggregator = await ConfigAggregator.create();
      connection = await Connection.create({
        authInfo: await AuthInfo.create({ username: testData.username }),
      });
      org = await Org.create({ connection, aggregator: configAggregator });

      const config: Config = await Config.create(Config.getDefaultOptions(true));
      config.set(OrgConfigProperties.TARGET_DEV_HUB, devHub);
      await config.write();

      await org.getConfigAggregator().reload();
    });

    it('validate is a scratch org', async () => {
      returnResult = { records: [{}] };
      const fields = await org.checkScratchOrg();
      deepStrictEqual(fields, connection.getAuthInfoFields());
    });

    it('validate is not scratch org', async () => {
      returnResult = { records: [] };
      try {
        await shouldThrow(org.checkScratchOrg());
      } catch (err) {
        expect(err).to.have.property('name', 'NoResultsError');
      }
    });

    it('validate is not scratch org', async () => {
      returnResult = 'throw';
      try {
        await shouldThrow(org.checkScratchOrg());
      } catch (err) {
        expect(err).to.have.property('name', 'NotADevHubError');
      }
    });
  });

  describe('getDevHubOrg', () => {
    const devHubUser = 'ray@gb.org';
    beforeEach(async () => {
      const mockDevHubData: MockTestOrgData = new MockTestOrgData();
      mockDevHubData.username = devHubUser;
      await $$.stubAuths(testData, mockDevHubData);
    });

    it.skip('steel thread', async () => {
      testData.createDevHubUsername(devHubUser);
      const org = await createOrgViaAuthInfo();

      const devHub: Optional<Org> = await org.getDevHubOrg();
      expect(devHub?.getUsername()).eq(devHubUser);
    });

    it('org is devhub', async () => {
      testData.makeDevHub();
      const org = await createOrgViaAuthInfo();

      const devHub: Optional<Org> | undefined = await org.getDevHubOrg();
      expect(devHub?.getUsername()).eq(testData.username);
    });
  });

  describe('refresh auth', () => {
    let url: string;
    type RequestInfo = { method: string } & AnyJson;

    beforeEach(() => {
      $$.fakeConnectionRequest = (requestInfo: RequestInfo): Promise<AnyJson> => {
        if (requestInfo.method === 'GET') {
          url = ensureString(ensureJsonMap(requestInfo).url);
          return Promise.resolve({});
        }
        throw new Error('refreshAuth should always a GET request to get the response body');
      };
    });
    it('should request an refresh token', async () => {
      const org = await createOrgViaAuthInfo();

      await org.refreshAuth();
      // Todo add the apiversion to the test string
      expect(url).to.include(`${testData.instanceUrl}/services/data/v`);
    });
  });

  describe('readUserAuthFiles', () => {
    let orgs: Org[];

    let mock0: MockTestOrgData;
    let mock1: MockTestOrgData;
    let mock2: MockTestOrgData;

    beforeEach(async () => {
      orgs = [];

      mock0 = new MockTestOrgData();
      mock1 = new MockTestOrgData();
      mock2 = new MockTestOrgData();

      await $$.stubAuths(mock0, mock1, mock2);

      orgs[0] = await Org.create({
        connection: await Connection.create({
          authInfo: await AuthInfo.create({ username: mock0.username }),
        }),
      });
      orgs[1] = await Org.create({
        connection: await Connection.create({
          authInfo: await AuthInfo.create({ username: mock1.username }),
        }),
      });
      orgs[2] = await Org.create({
        connection: await Connection.create({
          authInfo: await AuthInfo.create({ username: mock2.username }),
        }),
      });
    });

    it('should read all auth files from an org file', async () => {
      await orgs[0].addUsername(await AuthInfo.create({ username: orgs[1].getUsername() }));
      await orgs[0].addUsername(await AuthInfo.create({ username: orgs[2].getUsername() }));

      const orgUsers: AuthInfo[] = await orgs[0].readUserAuthFiles();
      let expectedUsers = [mock0.username, mock1.username, mock2.username];
      for (const info of orgUsers) {
        expectedUsers = expectedUsers.filter((user) => info.getFields().username !== user);
      }
      expect(expectedUsers.length).to.eq(0);
    });

    it('should read just the scratch org admin auth file when no org file', async () => {
      const orgUsers: AuthInfo[] = await orgs[0].readUserAuthFiles();
      let expectedUsers = [mock0.username];
      for (const info of orgUsers) {
        expectedUsers = expectedUsers.filter((user) => info.getFields().username !== user);
      }
      expect(expectedUsers.length).to.eq(0);
    });

    describe('removeUsername', () => {
      it('should remove all usernames', async () => {
        await orgs[0].addUsername(ensureString(orgs[1].getUsername()));
        await orgs[0].addUsername(ensureString(orgs[2].getUsername()));

        await orgs[0].removeUsername(ensureString(orgs[1].getUsername()));
        let usersPresent = ensureJsonArray($$.getConfigStubContents('OrgUsersConfig').usernames);
        expect(usersPresent.length).to.be.eq(2);
        expect(usersPresent).to.not.include(mock1.username);

        await orgs[0].removeUsername(ensureString(orgs[2].getUsername()));
        usersPresent = ensureJsonArray($$.getConfigStubContents('OrgUsersConfig').usernames);
        expect(usersPresent.length).to.be.eq(1);
        expect(usersPresent).to.not.include(mock2.username);
      });
    });
  });

  describe('determineDevHub', () => {
    it('should return true and cache if dev hub', async () => {
      const org = await Org.create({ aliasOrUsername: testData.username });
      $$.fakeConnectionRequest = async () => ({ records: [] });
      expect(org.isDevHubOrg()).to.be.false;
      expect(await org.determineIfDevHubOrg()).to.be.true;
      expect(org.isDevHubOrg()).to.be.true;
    });
    it('should return false and cache if dev hub', async () => {
      const org = await Org.create({ aliasOrUsername: testData.username });
      $$.fakeConnectionRequest = async () => {
        throw new Error();
      };
      expect(org.isDevHubOrg()).to.be.false;
      expect(await org.determineIfDevHubOrg()).to.be.false;
      expect(org.isDevHubOrg()).to.be.false;
    });
    it('should not call server is cached', async () => {
      testData.isDevHub = false;
      await $$.stubAuths(testData);
      const org = await Org.create({ aliasOrUsername: testData.username });
      const spy = $$.SANDBOX.spy();
      $$.fakeConnectionRequest = spy;
      expect(org.isDevHubOrg()).to.be.false;
      expect(await org.determineIfDevHubOrg()).to.be.false;
      expect(spy.called).to.be.false;
    });
    it('should call server is cached but forced', async () => {
      testData.isDevHub = false;
      await $$.stubAuths(testData);
      const org = await Org.create({ aliasOrUsername: testData.username });
      const spy = $$.SANDBOX.stub().returns(Promise.resolve({ records: [] }));
      $$.fakeConnectionRequest = spy;
      expect(org.isDevHubOrg()).to.be.false;
      expect(await org.determineIfDevHubOrg(true)).to.be.true;
      expect(spy.called).to.be.true;
      expect(org.isDevHubOrg()).to.be.true;
    });
  });

  describe('Sandboxes', () => {
    const statusResult = {
      records: [
        {
          Id: '0GR1Q000000LVf8WAG',
          SandboxName: 'test-sandbox',
          Status: 'Pending',
          LicenseType: 'DEVELOPER',
          SandboxInfoId: '0GQB0000000TVobOAG',
          CreatedDate: '2023-09-27T20:50:26.000+0000',
          SandboxOrg: '00D1u000001QQZz',
        },
      ],
    };

    const sandboxProcessFields = [
      'Id',
      'Status',
      'SandboxName',
      'SandboxInfoId',
      'LicenseType',
      'CreatedDate',
      'CopyProgress',
      'SandboxOrganization',
      'SourceId',
      'Description',
      'EndDate',
      'Features',
    ];

    let prodTestData: MockTestOrgData;
    let prod: Org;

    beforeEach(async () => {
      prodTestData = new MockTestOrgData();
      prod = await createOrgViaAuthInfo(prodTestData.username);
    });

    describe('createSandbox', () => {
      let createStub: SinonStub;
      let querySandboxProcessStub: SinonStub;
      let pollStatusAndAuthStub: SinonStub;

      beforeEach(async () => {
        createStub = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'create').resolves({
          id: '0GQ4p000000U6nFGAS',
          success: true,
        });
        querySandboxProcessStub = stubMethod($$.SANDBOX, prod, 'querySandboxProcess').resolves();
        pollStatusAndAuthStub = stubMethod($$.SANDBOX, prod, 'pollStatusAndAuth').resolves();
      });

      it('will create the SandboxInfo sObject correctly', async () => {
        await prod.createSandbox({ SandboxName: 'testSandbox' }, { wait: Duration.seconds(30) });
        expect(createStub.calledOnce).to.be.true;
        expect(querySandboxProcessStub.calledOnce).to.be.true;
        expect(pollStatusAndAuthStub.calledOnce).to.be.true;
      });

      it('will create the SandboxInfo sObject correctly with features as an array', async () => {
        await prod.createSandbox(
          { SandboxName: 'testSandbox', Features: ['SandboxStorage'] },
          { wait: Duration.seconds(30) }
        );
        expect(createStub.calledOnce).to.be.true;
        expect(querySandboxProcessStub.calledOnce).to.be.true;
        expect(pollStatusAndAuthStub.calledOnce).to.be.true;
        const createCallArgs = createStub.firstCall.args;
        expect(createCallArgs[0]).to.equal('SandboxInfo');
        expect(createCallArgs[1]).to.deep.include({
          SandboxName: 'testSandbox',
          Features: '["SandboxStorage"]',
        });
      });

      it('will create the SandboxInfo sObject correctly with features as a string', async () => {
        await prod.createSandbox(
          { SandboxName: 'testSandbox', Features: '["SandboxStorage"]' },
          { wait: Duration.seconds(30) }
        );
        expect(createStub.calledOnce).to.be.true;
        expect(querySandboxProcessStub.calledOnce).to.be.true;
        expect(pollStatusAndAuthStub.calledOnce).to.be.true;
        const createCallArgs = createStub.firstCall.args;
        expect(createCallArgs[0]).to.equal('SandboxInfo');
        expect(createCallArgs[1]).to.deep.include({
          SandboxName: 'testSandbox',
          Features: '["SandboxStorage"]',
        });
      });

      it('will create the SandboxInfo sObject correctly with PostCopyConfig as an array', async () => {
        const postCopyConfig = [
          {
            ConfigurationName: 'OutboundMessages',
            Label: 'R12 Endpoint',
            Fields: { EndpointUrl: 'Url' },
            IsActive: true,
            ExecutionOrder: 1,
          },
        ];
        await prod.createSandbox(
          { SandboxName: 'testSandbox', PostCopyConfig: postCopyConfig },
          { wait: Duration.seconds(30) }
        );
        expect(createStub.calledOnce).to.be.true;
        const createCallArgs = createStub.firstCall.args;
        expect(createCallArgs[0]).to.equal('SandboxInfo');
        expect(createCallArgs[1]).to.deep.include({
          SandboxName: 'testSandbox',
          PostCopyConfig: JSON.stringify(postCopyConfig),
        });
      });

      it('will create the SandboxInfo sObject correctly with PostCopyConfig as a string', async () => {
        const postCopyConfig =
          '[{"ConfigurationName":"OutboundMessages","Label":"R12 Endpoint","Fields":{"EndpointUrl":"Url"},"IsActive":true,"ExecutionOrder":1}]';
        await prod.createSandbox(
          { SandboxName: 'testSandbox', PostCopyConfig: postCopyConfig },
          { wait: Duration.seconds(30) }
        );
        expect(createStub.calledOnce).to.be.true;
        const createCallArgs = createStub.firstCall.args;
        expect(createCallArgs[0]).to.equal('SandboxInfo');
        expect(createCallArgs[1]).to.deep.include({
          SandboxName: 'testSandbox',
          PostCopyConfig: postCopyConfig,
        });
      });

      it('will create the SandboxInfo sObject correctly with ExtensionConfig as an object', async () => {
        const extensionConfig = { ['marketing_cloud']: { businessUnit: 'BU1' } };
        await prod.createSandbox(
          { SandboxName: 'testSandbox', ExtensionConfig: extensionConfig },
          { wait: Duration.seconds(30) }
        );
        expect(createStub.calledOnce).to.be.true;
        expect(createStub.firstCall.args[1]).to.deep.include({
          SandboxName: 'testSandbox',
          ExtensionConfig: JSON.stringify(extensionConfig),
        });
      });

      it('will create the SandboxInfo sObject correctly with ExtensionConfig as a string', async () => {
        const extensionConfig = '{"marketing_cloud":{"businessUnit":"BU1"}}';
        await prod.createSandbox(
          { SandboxName: 'testSandbox', ExtensionConfig: extensionConfig },
          { wait: Duration.seconds(30) }
        );
        expect(createStub.calledOnce).to.be.true;
        expect(createStub.firstCall.args[1]).to.deep.include({
          SandboxName: 'testSandbox',
          ExtensionConfig: extensionConfig,
        });
      });

      it('will not send ExtensionConfig on create when it is not provided', async () => {
        await prod.createSandbox({ SandboxName: 'testSandbox' }, { wait: Duration.seconds(30) });
        expect(createStub.calledOnce).to.be.true;
        expect(createStub.firstCall.args[1]).to.not.have.property('ExtensionConfig');
      });

      it('will throw an error if it fails to create SandboxInfo', async () => {
        createStub.restore();
        createStub = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'create').resolves({
          error: 'duplicate value found: SandboxName duplicates value on record with id: 0GQ4p000000U6rv',
          success: false,
        });
        try {
          await shouldThrow(prod.createSandbox({ SandboxName: 'testSandbox' }, { wait: Duration.seconds(30) }));
        } catch (e) {
          expect(createStub.calledOnce).to.be.true;
          expect((e as Error).message).to.include('The sandbox org creation failed with a result of');
          expect((e as Error).message).to.include(
            'duplicate value found: SandboxName duplicates value on record with id: 0GQ4p000000U6rv'
          );
          expect((e as SfError).exitCode).to.equal(1);
        }
      });

      it('will auth sandbox user correctly', async () => {
        const sandboxResponse = {
          SandboxName: 'test',
          EndDate: '2021-19-06T20:25:46.000+0000',
        } as SandboxProcessObject;
        const requestStub = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'request').resolves();
        const instanceUrl = 'http://instance.123.salesforce.com.services/data/v50.0/tooling/';
        stubMethod($$.SANDBOX, prod.getConnection().tooling, '_baseUrl').returns(instanceUrl);

        // @ts-expect-error because private method
        await prod.sandboxSignupComplete(sandboxResponse);
        expect(requestStub.firstCall.args).to.deep.include({
          body: JSON.stringify({
            clientId: prod.getConnection().getAuthInfoFields().clientId,
            sandboxName: sandboxResponse.SandboxName,
            callbackUrl: 'http://localhost:1717/OauthRedirect',
          }),
          headers: {
            'Content-Type': 'application/json',
          },
          method: 'POST',
          url: `${instanceUrl}/sandboxAuth`,
        });
      });

      it('will throw SandboxAuthIncompleteError on INVALID_STATUS', async () => {
        const sandboxResponse = {
          SandboxName: 'test',
          EndDate: '2021-19-06T20:25:46.000+0000',
        } as SandboxProcessObject;
        const err = new Error('could not auth');
        err.name = 'INVALID_STATUS';
        // @ts-expect-error - type not assignable
        stubMethod<SandboxUserAuthResponse>($$.SANDBOX, prod.getConnection().tooling, 'request').throws(err);

        try {
          // @ts-expect-error because private method
          await shouldThrow(prod.sandboxSignupComplete(sandboxResponse));
        } catch (e) {
          const error = e as SfError;
          expect(error.name).to.equal('SandboxAuthIncompleteError');
          expect(error.message).to.include('could not auth');
          expect(error.cause).to.equal(err);
        }
      });
    });

    describe('refreshSandbox', () => {
      const sbxInfo: SandboxInfo = {
        Id: '0GQ4p000000U6nFGAS',
        SandboxName: 'testSbx1',
        LicenseType: 'DEVELOPER',
        HistoryDays: 0,
        CopyChatter: false,
        AutoActivate: true,
        IsDeleted: false,
        CreatedDate: '2024-02-16T17:06:47.000+0000',
        CreatedById: '005B0000004TiUpIAK',
        LastModifiedDate: '2024-02-16T17:06:47.000+0000',
        LastModifiedById: '005B0000004TiUpIAK',
      };
      const sbxProcess = {
        attributes: {
          type: 'SandboxProcess',
          url: '/services/data/v60.0/tooling/sobjects/SandboxProcess/0GR1Q0000004kmaWAA',
        },
        Id: '0GR1Q0000004kmaWAA',
        Status: 'Activating',
        SandboxName: 'sbxGS02',
        SandboxInfoId: '0GQ1Q0000004iQDWAY',
        LicenseType: 'DEVELOPER',
        CreatedDate: '2024-02-21T23:06:58.000+0000',
        CopyProgress: 95,
        SandboxOrganization: '00DDX000000QT3W',
        SourceId: null,
        Description: null,
        EndDate: null,
      };
      let updateStub: SinonStub;
      let querySandboxProcessStub: SinonStub;
      let pollStatusAndAuthStub: SinonStub;

      beforeEach(async () => {
        updateStub = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'update').resolves({
          id: '0GQ4p000000U6nFGAS',
          success: true,
        });
        querySandboxProcessStub = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'query');
        pollStatusAndAuthStub = stubMethod($$.SANDBOX, prod, 'pollStatusAndAuth').resolves(sbxProcess);
      });

      it('will refresh the SandboxInfo sObject correctly with polling', async () => {
        querySandboxProcessStub.resolves({ records: [sbxProcess] });
        const expectedQuery = `SELECT ${sandboxProcessFields.join(',')} FROM SandboxProcess WHERE SandboxName='${
          sbxInfo.SandboxName
        }' ORDER BY CreatedDate DESC`;

        const result = await prod.refreshSandbox(sbxInfo, { wait: Duration.seconds(30) });

        expect(updateStub.calledOnce).to.be.true;
        expect(updateStub.firstCall.args[0]).to.equal('SandboxInfo');
        expect(updateStub.firstCall.args[1]).to.equal(sbxInfo);
        expect(querySandboxProcessStub.calledOnce).to.be.true;
        expect(querySandboxProcessStub.firstCall.args[0]).to.equal(expectedQuery);
        expect(pollStatusAndAuthStub.calledOnce).to.be.true;
        expect(result).to.equal(sbxProcess);
      });

      it('will refresh the SandboxInfo sObject correctly async', async () => {
        querySandboxProcessStub.resolves({ records: [sbxProcess] });
        const expectedQuery = `SELECT ${sandboxProcessFields.join(',')} FROM SandboxProcess WHERE SandboxName='${
          sbxInfo.SandboxName
        }' ORDER BY CreatedDate DESC`;

        const result = await prod.refreshSandbox(sbxInfo, { async: true });

        expect(updateStub.calledOnce).to.be.true;
        expect(updateStub.firstCall.args[0]).to.equal('SandboxInfo');
        expect(updateStub.firstCall.args[1]).to.equal(sbxInfo);
        expect(querySandboxProcessStub.calledOnce).to.be.true;
        expect(querySandboxProcessStub.firstCall.args[0]).to.equal(expectedQuery);
        expect(pollStatusAndAuthStub.called).to.be.false;
        expect(result).to.equal(sbxProcess);
      });

      it('will throw an error if it fails to update the SandboxInfo', async () => {
        updateStub.restore();
        updateStub = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'update').resolves({
          error: 'duplicate value found',
          success: false,
        });
        try {
          await shouldThrow(prod.refreshSandbox(sbxInfo, { async: true }));
        } catch (e) {
          expect(updateStub.calledOnce).to.be.true;
          expect((e as Error).message).to.include('The sandbox org refresh failed with a result of');
          expect((e as Error).message).to.include('duplicate value found');
          expect((e as SfError).exitCode).to.equal(1);
        }
      });

      it('will refresh the SandboxInfo sObject correctly with PostCopyConfig as an array', async () => {
        querySandboxProcessStub.resolves({ records: [sbxProcess] });
        const postCopyConfig = [
          {
            ConfigurationName: 'OutboundMessages',
            Label: 'R12 Endpoint',
            Fields: { EndpointUrl: 'Url' },
            IsActive: true,
            ExecutionOrder: 1,
          },
        ];
        const sbxInfoWithPostCopy: SandboxInfo = { ...sbxInfo, PostCopyConfig: postCopyConfig };

        await prod.refreshSandbox(sbxInfoWithPostCopy, { async: true });

        expect(updateStub.calledOnce).to.be.true;
        expect(updateStub.firstCall.args[0]).to.equal('SandboxInfo');
        expect(updateStub.firstCall.args[1]).to.deep.include({
          SandboxName: sbxInfo.SandboxName,
          PostCopyConfig: JSON.stringify(postCopyConfig),
        });
      });

      it('will refresh the SandboxInfo sObject correctly with PostCopyConfig as a string', async () => {
        querySandboxProcessStub.resolves({ records: [sbxProcess] });
        const postCopyConfig =
          '[{"ConfigurationName":"OutboundMessages","Label":"R12 Endpoint","Fields":{"EndpointUrl":"Url"},"IsActive":true,"ExecutionOrder":1}]';
        const sbxInfoWithPostCopy: SandboxInfo = { ...sbxInfo, PostCopyConfig: postCopyConfig };

        await prod.refreshSandbox(sbxInfoWithPostCopy, { async: true });

        expect(updateStub.calledOnce).to.be.true;
        expect(updateStub.firstCall.args[0]).to.equal('SandboxInfo');
        expect(updateStub.firstCall.args[1]).to.deep.include({
          SandboxName: sbxInfo.SandboxName,
          PostCopyConfig: postCopyConfig,
        });
      });

      it('will refresh the SandboxInfo sObject correctly with ExtensionConfig as an object', async () => {
        querySandboxProcessStub.resolves({ records: [sbxProcess] });
        const extensionConfig = { ['commerce_cloud']: { acknowledged: true } };

        await prod.refreshSandbox({ ...sbxInfo, ExtensionConfig: extensionConfig }, { async: true });

        expect(updateStub.calledOnce).to.be.true;
        expect(updateStub.firstCall.args[1]).to.deep.include({
          SandboxName: sbxInfo.SandboxName,
          ExtensionConfig: JSON.stringify(extensionConfig),
        });
      });

      it('will not send ExtensionConfig on refresh when it is not provided', async () => {
        querySandboxProcessStub.resolves({ records: [sbxProcess] });

        await prod.refreshSandbox(sbxInfo, { async: true });

        expect(updateStub.calledOnce).to.be.true;
        expect(updateStub.firstCall.args[1]).to.not.have.property('ExtensionConfig');
        expect(querySandboxProcessStub.firstCall.firstArg).to.not.include('ExtensionConfig');
      });
    });

    describe('cloneSandbox', () => {
      let createStub: sinon.SinonStub;
      let querySandboxProcessStub: sinon.SinonStub;
      let pollStatusAndAuthStub: sinon.SinonStub;
      let devHubQueryStub: sinon.SinonStub;

      const orgId = '0GQ4p000000U6nFGAS';

      beforeEach(async () => {
        createStub = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'create').resolves({
          id: orgId,
          success: true,
        });
        querySandboxProcessStub = stubMethod($$.SANDBOX, prod, 'querySandboxProcess').resolves({
          Id: '00D56000000CDsAKJS',
        });
        pollStatusAndAuthStub = stubMethod($$.SANDBOX, prod, 'pollStatusAndAuth').resolves();
        devHubQueryStub = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'query').resolves({
          records: [
            {
              Id: orgId,
            },
          ],
        });

        // SourceSandbox
        await prod.createSandbox({ SandboxName: 'testSandbox' }, { wait: Duration.seconds(30) });

        // reset the history of these stubs so we only look at what happens with `cloneSandbox()`
        createStub.resetHistory();
        pollStatusAndAuthStub.resetHistory();
        querySandboxProcessStub.resetHistory();
        devHubQueryStub.resetHistory();
      });

      it('will clone the sandbox given a SandBoxName', async () => {
        await prod.cloneSandbox({ SandboxName: 'testSandbox' }, 'testSandbox', { wait: Duration.seconds(30) });
        expect(createStub.calledOnce).to.be.true;
        expect(querySandboxProcessStub.calledTwice).to.be.true;
        expect(pollStatusAndAuthStub.calledOnce).to.be.true;
      });

      it('fails to get sanboxInfo from tooling.query', async () => {
        querySandboxProcessStub.restore();
        devHubQueryStub.restore();
        devHubQueryStub = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'query').throws();
        try {
          await prod.cloneSandbox({ SandboxName: 'testSandbox' }, 'testSandbox', { wait: Duration.seconds(30) });
          fail('the above should throw an error');
        } catch (e) {
          expect(devHubQueryStub.calledOnce).to.be.true;
          expect(createStub.called).to.be.false;
          expect(pollStatusAndAuthStub.called).to.be.false;
        }
      });

      it('when creating sandbox tooling create rejects', async () => {
        createStub.restore();
        createStub = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'create').rejects();
        try {
          await prod.cloneSandbox({ SandboxName: 'testSandbox' }, 'testSandbox', { wait: Duration.seconds(30) });
          fail('the above should throw an error');
        } catch (e) {
          expect(createStub.calledOnce).to.be.true;
          expect(querySandboxProcessStub.calledOnce).to.be.true;
          expect(pollStatusAndAuthStub.called).to.be.false;
          expect(devHubQueryStub.called).to.be.false;
        }
      });

      it('when creating sandbox with features', async () => {
        const sandboxDefinition = {
          SandboxName: 'testSandboxWithFeatures',
          Features: ['SandboxStorage'],
        };

        await prod.cloneSandbox(sandboxDefinition, 'testSandbox', { wait: Duration.seconds(30) });

        expect(createStub.calledOnce).to.be.true;
        expect(querySandboxProcessStub.calledTwice).to.be.true;
        expect(pollStatusAndAuthStub.calledOnce).to.be.true;

        const createCallArgs = createStub.firstCall.args;
        expect(createCallArgs[0]).to.equal('SandboxInfo');
        expect(createCallArgs[1]).to.deep.include({
          SandboxName: 'testSandboxWithFeatures',
          Features: '["SandboxStorage"]',
        });
      });
    });

    describe('resumeSandbox', () => {
      const expectedSoql = `SELECT ${sandboxProcessFields.join(
        ','
      )} FROM SandboxProcess WHERE %s ORDER BY CreatedDate DESC`;
      let lifecycleSpy: SinonSpy;
      let queryStub: SinonStub;
      let pollStatusAndAuthSpy: SinonSpy;

      beforeEach(async () => {
        queryStub = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'query');
        pollStatusAndAuthSpy = spyMethod($$.SANDBOX, prod, 'pollStatusAndAuth');
        lifecycleSpy = spyMethod($$.SANDBOX, Lifecycle.prototype, 'emit');
      });

      it('should resume a sandbox process by SandboxProcess ID', async () => {
        queryStub.resolves(statusResult);
        const sbxProcessId = statusResult.records[0].Id;

        try {
          await shouldThrow(prod.resumeSandbox({ SandboxProcessObjId: sbxProcessId }));
        } catch (err) {
          // Expect a "SandboxCreateNotCompleteError" since the status is Pending
          const error = err as SfError;
          expect(error.name).to.equal('SandboxCreateNotCompleteError');
          expect(queryStub.firstCall.firstArg).to.equal(format(expectedSoql, `Id='${sbxProcessId}'`));
          expect(pollStatusAndAuthSpy.called).to.be.false;
          expect(lifecycleSpy.calledWith(SandboxEvents.EVENT_RESUME, statusResult.records[0])).to.be.true;
          expect(lifecycleSpy.calledWith(SandboxEvents.EVENT_ASYNC_RESULT, statusResult.records[0])).to.be.true;
        }
      });

      it('should resume a sandbox process by SandboxName', async () => {
        queryStub.resolves(statusResult);
        const sbxName = statusResult.records[0].SandboxName;

        try {
          await shouldThrow(prod.resumeSandbox({ SandboxName: sbxName }));
        } catch (err) {
          // Expect a "SandboxCreateNotCompleteError" since the status is Pending
          const error = err as SfError;
          expect(error.name).to.equal('SandboxCreateNotCompleteError');
          expect(queryStub.firstCall.firstArg).to.equal(format(expectedSoql, `SandboxName='${sbxName}'`));
          expect(pollStatusAndAuthSpy.called).to.be.false;
          expect(lifecycleSpy.calledWith(SandboxEvents.EVENT_RESUME, statusResult.records[0])).to.be.true;
          expect(lifecycleSpy.calledWith(SandboxEvents.EVENT_ASYNC_RESULT, statusResult.records[0])).to.be.true;
        }
      });

      it('should resume a sandbox process by SandboxName that returns multiple SandboxProcesses', async () => {
        const completedSbxProcess = Object.assign({}, statusResult.records[0], {
          CreatedDate: '2023-09-25T20:50:26.000+0000',
          Status: 'Completed',
        });
        const pendingSbxProcess = Object.assign({}, statusResult.records[0]);
        queryStub.resolves({ records: [pendingSbxProcess, completedSbxProcess] });
        const sbxName = statusResult.records[0].SandboxName;

        try {
          await shouldThrow(prod.resumeSandbox({ SandboxName: sbxName }));
        } catch (err) {
          // Expect a "SandboxCreateNotCompleteError" since the status is Pending
          const error = err as SfError;
          expect(error.name).to.equal('SandboxCreateNotCompleteError');
          expect(queryStub.firstCall.firstArg).to.equal(format(expectedSoql, `SandboxName='${sbxName}'`));
          expect(pollStatusAndAuthSpy.called).to.be.false;
          expect(lifecycleSpy.calledWith(SandboxEvents.EVENT_RESUME, pendingSbxProcess)).to.be.true;
          expect(lifecycleSpy.calledWith(SandboxEvents.EVENT_ASYNC_RESULT, pendingSbxProcess)).to.be.true;

          // Ensure this event is fired with the correct payload, since it communicates all the
          // SandboxProcesses that can be resumed to any listeners, such as the `org resume sandbox` command.
          expect(
            lifecycleSpy.calledWith(SandboxEvents.EVENT_MULTIPLE_SBX_PROCESSES, [
              pendingSbxProcess,
              completedSbxProcess,
            ])
          ).to.be.true;
        }
      });

      it('should resume a sandbox process by ID and poll by ID', async () => {
        queryStub.resolves(statusResult);
        const querySbxProcessIdSpy = spyMethod($$.SANDBOX, prod, 'querySandboxProcessById');
        const sbxProcessId = statusResult.records[0].Id;

        try {
          await shouldThrow(
            prod.resumeSandbox(
              { SandboxProcessObjId: sbxProcessId },
              { wait: Duration.milliseconds(500), interval: Duration.milliseconds(100) }
            )
          );
        } catch (err) {
          // Expect a client timed out error
          const error = err as SfError;
          expect(error.name).to.equal('PollingClientTimeout');
          expect(queryStub.firstCall.firstArg).to.equal(format(expectedSoql, `Id='${sbxProcessId}'`));
          expect(queryStub.secondCall.firstArg).to.equal(format(expectedSoql, `Id='${sbxProcessId}'`));
          expect(pollStatusAndAuthSpy.called).to.be.true;
          expect(querySbxProcessIdSpy.called).to.be.true;
          expect(querySbxProcessIdSpy.firstCall.firstArg).to.equal(statusResult.records[0].Id);
          expect(lifecycleSpy.calledWith(SandboxEvents.EVENT_RESUME, statusResult.records[0])).to.be.true;
          expect(lifecycleSpy.calledWith(SandboxEvents.EVENT_STATUS)).to.be.true;
        }
      });

      it('should resume a sandbox process by Name and poll by ID', async () => {
        queryStub.resolves(statusResult);
        const querySbxProcessIdSpy = spyMethod($$.SANDBOX, prod, 'querySandboxProcessById');
        const sbxProcessId = statusResult.records[0].Id;
        const sbxName = statusResult.records[0].SandboxName;

        try {
          await shouldThrow(
            prod.resumeSandbox(
              { SandboxName: sbxName },
              { wait: Duration.milliseconds(500), interval: Duration.milliseconds(100) }
            )
          );
        } catch (err) {
          // Expect a client timed out error
          const error = err as SfError;
          expect(error.name).to.equal('PollingClientTimeout');
          expect(queryStub.firstCall.firstArg).to.equal(format(expectedSoql, `SandboxName='${sbxName}'`));
          expect(queryStub.secondCall.firstArg).to.equal(format(expectedSoql, `Id='${sbxProcessId}'`));
          expect(pollStatusAndAuthSpy.called).to.be.true;
          expect(querySbxProcessIdSpy.called).to.be.true;
          expect(querySbxProcessIdSpy.firstCall.firstArg).to.equal(statusResult.records[0].Id);
          expect(lifecycleSpy.calledWith(SandboxEvents.EVENT_RESUME, statusResult.records[0])).to.be.true;
          expect(lifecycleSpy.calledWith(SandboxEvents.EVENT_STATUS)).to.be.true;
        }
      });

      it('will throw SandboxAuthNotCompleteError when writeSandboxAuthFile fails (wait=0, status=Completed)', async () => {
        const completedSbxProcess = Object.assign({}, statusResult.records[0], { Status: 'Completed' });
        queryStub.resolves({ records: [completedSbxProcess] });
        const sandboxInfo = { authUserName: 'test@example.com' } as SandboxUserAuthResponse;
        stubMethod($$.SANDBOX, prod, 'sandboxSignupComplete').resolves(sandboxInfo);
        const writeErr = new Error('disk full');
        stubMethod($$.SANDBOX, prod, 'writeSandboxAuthFile').throws(writeErr);

        try {
          await shouldThrow(
            prod.resumeSandbox({ SandboxName: completedSbxProcess.SandboxName }, { wait: Duration.seconds(0) })
          );
        } catch (e) {
          const error = e as SfError;
          expect(error.name).to.equal('SandboxAuthNotCompleteError');
          expect(error.message).to.include('disk full');
          expect(error.cause).to.equal(writeErr);
        }
      });
    });

    describe('writeSandboxAuthFile DPoP', () => {
      const sandboxProcess = { Id: '0GR1Q000000LVf8WAG', SandboxName: 'test-sandbox' } as SandboxProcessObject;
      const sandboxRes = {
        authUserName: 'sandbox@example.com.test',
        authCode: 'sandbox-auth-code',
        loginUrl: 'https://test.salesforce.com',
        instanceUrl: 'https://sandbox.my.salesforce.com',
      };
      let createStub: SinonStub;

      beforeEach(() => {
        const sandboxAuthInfo = { save: $$.SANDBOX.stub().resolves(), getFields: () => ({ orgId: '00Dsandbox' }) };
        createStub = stubMethod($$.SANDBOX, AuthInfo, 'create').resolves(sandboxAuthInfo);
        stubMethod($$.SANDBOX, prod, 'setSandboxConfig').resolves(prod);
        stubMethod($$.SANDBOX, prod.getConnection(), 'getAuthInfoFields').returns({
          username: prodTestData.username,
          clientId: 'connected-app',
          privateKey: 'path/to/server.key',
          dpopKeyReference: 'prod-key-reference',
        });
      });

      // @ts-expect-error because private method
      const writeAuthFile = (): Promise<void> => prod.writeSandboxAuthFile(sandboxProcess, sandboxRes);

      it("leaves the DPoP mode to AuthInfo, which follows the production org, and never passes the production org's key", async () => {
        await writeAuthFile();

        const [options] = createStub.firstCall.args as [AuthInfo.Options];
        expect(options).to.include({ parentUsername: prodTestData.username });
        expect(options).to.not.have.property('dpop');
        expect(options).to.not.have.property('dpopKey');
        expect(options.oauth2Options).to.not.have.property('dpopKeyReference');
      });

      it('passes on the error that names the production org when the app requires DPoP', async () => {
        const dpopRequired = new SfError('requires DPoP', 'DpopRequiredForChildOrgError');
        createStub.rejects(dpopRequired);

        try {
          await shouldThrow(writeAuthFile());
        } catch (e) {
          expect(e).to.equal(dpopRequired);
        }
      });

      it("deletes a refreshed sandbox's old DPoP key before removing its auth file", async () => {
        const stateAggregator = await StateAggregator.getInstance();
        const oldSandbox = { username: sandboxRes.authUserName, dpopKeyReference: 'old-sandbox-key' };
        stubMethod($$.SANDBOX, stateAggregator.orgs, 'read').resolves(oldSandbox);
        stubMethod($$.SANDBOX, stateAggregator.orgs, 'readAll').resolves([oldSandbox]);
        stubMethod($$.SANDBOX, stateAggregator.orgs, 'get').returns(oldSandbox);
        stubMethod($$.SANDBOX, stateAggregator.orgs, 'getAll').returns([oldSandbox]);
        const deleteKeyStub = stubMethod($$.SANDBOX, DpopKey, 'delete').resolves();

        await writeAuthFile();

        expect(deleteKeyStub.calledOnceWith('old-sandbox-key')).to.be.true;
        expect(deleteKeyStub.calledBefore($$.stubs.configRemove)).to.be.true;
      });

      it("keeps a refreshed sandbox's old DPoP key when another authorization also uses it", async () => {
        const stateAggregator = await StateAggregator.getInstance();
        const oldSandbox = { username: sandboxRes.authUserName, dpopKeyReference: 'shared-key' };
        const other = { username: 'other@example.com', dpopKeyReference: 'shared-key' };
        stubMethod($$.SANDBOX, stateAggregator.orgs, 'read').resolves(oldSandbox);
        stubMethod($$.SANDBOX, stateAggregator.orgs, 'readAll').resolves([oldSandbox, other]);
        stubMethod($$.SANDBOX, stateAggregator.orgs, 'get').returns(oldSandbox);
        stubMethod($$.SANDBOX, stateAggregator.orgs, 'getAll').returns([oldSandbox, other]);
        const deleteKeyStub = stubMethod($$.SANDBOX, DpopKey, 'delete').resolves();

        await writeAuthFile();

        expect(deleteKeyStub.called).to.be.false;
      });
    });

    describe('sandboxStatus', () => {
      let queryStub: SinonStub;
      let pollStatusAndAuthStub: SinonStub;
      const sandboxNameIn = 'test-sandbox';
      const queryStr = `SELECT ${sandboxProcessFields.join(
        ','
      )} FROM SandboxProcess WHERE SandboxName='${sandboxNameIn}' AND Status != 'D' ORDER BY CreatedDate DESC LIMIT 1`;

      beforeEach(async () => {
        queryStub = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'query');
        pollStatusAndAuthStub = stubMethod($$.SANDBOX, prod, 'pollStatusAndAuth').resolves(statusResult.records[0]);
      });

      it('should return sandbox status', async () => {
        queryStub.resolves(statusResult);
        const result = await prod.sandboxStatus(sandboxNameIn, { wait: Duration.minutes(10) });
        expect(queryStub.calledOnce).to.be.true;
        expect(queryStub.firstCall.firstArg).to.be.equal(queryStr);
        expect(pollStatusAndAuthStub.calledOnce).to.be.true;
        expect(result).to.be.equal(statusResult.records[0]);
      });

      it('should fail when query returns empty records for the sandbox', async () => {
        queryStub.resolves({ records: [] });
        try {
          await shouldThrow(prod.sandboxStatus(sandboxNameIn, { wait: Duration.minutes(10) }));
        } catch (e) {
          expect((e as Error).message).to.be.equal(
            messages.getMessage('SandboxProcessNotFoundBySandboxName', [sandboxNameIn])
          );
          expect(queryStub.calledOnce).to.be.true;
          expect(queryStub.firstCall.firstArg).to.be.equal(queryStr);
          expect(pollStatusAndAuthStub.called).to.be.false;
        }
      });

      it('should fail when query returns multiple records for the sandbox', async () => {
        queryStub.resolves({ records: [...statusResult.records, ...statusResult.records] });
        try {
          await shouldThrow(prod.sandboxStatus(sandboxNameIn, { wait: Duration.minutes(10) }));
        } catch (e) {
          expect((e as Error).message).to.be.equal(
            messages.getMessage('MultiSandboxProcessNotFoundBySandboxName', [sandboxNameIn])
          );
          expect(queryStub.calledOnce).to.be.true;
          expect(queryStub.firstCall.firstArg).to.be.equal(queryStr);
          expect(pollStatusAndAuthStub.called).to.be.false;
        }
      });
    });

    describe('querySandboxProcess', () => {
      let queryStub: SinonStub;

      beforeEach(async () => {
        queryStub = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'query');
      });

      it('removes SandboxProcesses of Deleting or Deleted', async () => {
        const deletingSbxProcess = Object.assign({}, statusResult.records[0], { Status: 'Deleting' });
        const deletedSbxProcess = Object.assign({}, statusResult.records[0], { Status: 'Deleted' });
        queryStub.resolves({ records: [deletingSbxProcess, statusResult.records[0], deletedSbxProcess] });
        const where = 'name="foo"';
        const expectedSoql = `SELECT ${sandboxProcessFields.join(
          ','
        )} FROM SandboxProcess WHERE ${where} ORDER BY CreatedDate DESC`;

        // @ts-ignore Testing a private method
        const sbxProcess = await prod.querySandboxProcess(where);
        expect(sbxProcess).to.deep.equal(statusResult.records[0]);
        expect(queryStub.calledOnce).to.be.true;
        expect(queryStub.firstCall.firstArg).to.equal(expectedSoql);
      });

      it('should throw error when no records found', async () => {
        queryStub.resolves({ records: [] });
        try {
          // @ts-ignore Testing a private method
          await shouldThrow(prod.querySandboxProcess(''));
        } catch (e) {
          expect(queryStub.calledOnce).to.be.true;
          const err = e as SfError;
          expect(err.name).to.equal(SingleRecordQueryErrors.NoRecords);
          expect(err.message).to.include('No record found for');
        }
      });

      it('should throw error when multiple found and provide the SbxProcesses on err.data, sorting DESC', async () => {
        const sbxProcess0925 = Object.assign({}, statusResult.records[0], {
          CreatedDate: '2023-09-25T20:50:26.000+0000',
        });
        const sbxProcess0927 = Object.assign({}, statusResult.records[0]);
        const sbxProcess0930 = Object.assign({}, statusResult.records[0], {
          CreatedDate: '2023-09-30T20:50:26.000+0000',
        });
        const expectedSbxProcesses = [sbxProcess0930, sbxProcess0927, sbxProcess0925];
        queryStub.resolves({ records: expectedSbxProcesses });

        try {
          // @ts-ignore Testing a private method
          await shouldThrow(prod.querySandboxProcess(''));
        } catch (e) {
          expect(queryStub.calledOnce).to.be.true;
          const err = e as SfError;
          expect(err.name).to.equal(SingleRecordQueryErrors.MultipleRecords);
          expect(err.message).to.equal('The query returned more than 1 record');
          expect(err.data).to.deep.equal(expectedSbxProcesses);
        }
      });
    });

    describe('querySandboxExtensionConfig', () => {
      let queryStub: SinonStub;

      beforeEach(() => {
        queryStub = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'query');
      });

      it('returns the parsed ExtensionConfig of the latest SandboxProcess', async () => {
        const extensionConfig = { ['marketing_cloud']: { businessUnit: 'BU1' } };
        queryStub.resolves({ totalSize: 1, records: [{ ExtensionConfig: JSON.stringify(extensionConfig) }] });

        const result = await prod.querySandboxExtensionConfig('mySbx');

        expect(queryStub.firstCall.firstArg).to.equal(
          "SELECT ExtensionConfig FROM SandboxProcess WHERE SandboxName='mySbx' AND Status != 'D' ORDER BY CreatedDate DESC LIMIT 1"
        );
        expect(result).to.deep.equal(extensionConfig);
      });

      it('returns the config for every extension in the ExtensionConfig', async () => {
        const extensionConfig = {
          ['marketing_cloud']: { businessUnit: 'BU1' },
          ['commerce_cloud']: { acknowledged: true },
        };
        queryStub.resolves({ totalSize: 1, records: [{ ExtensionConfig: JSON.stringify(extensionConfig) }] });

        expect(await prod.querySandboxExtensionConfig('mySbx')).to.deep.equal(extensionConfig);
      });

      it('returns undefined when no config was sent', async () => {
        queryStub.resolves({ totalSize: 1, records: [{ ExtensionConfig: null }] });

        expect(await prod.querySandboxExtensionConfig('mySbx')).to.be.undefined;
      });

      it('throws NoRecords when no SandboxProcess is found', async () => {
        queryStub.resolves({ totalSize: 0, records: [] });

        try {
          await shouldThrow(prod.querySandboxExtensionConfig('mySbx'));
        } catch (e) {
          expect((e as Error).name).to.equal(SingleRecordQueryErrors.NoRecords);
        }
      });

      it('returns undefined when the org rejects the field with INVALID_FIELD', async () => {
        queryStub.rejects(
          Object.assign(new Error("No such column 'ExtensionConfig' on entity 'SandboxProcess'."), {
            name: 'INVALID_FIELD',
          })
        );

        expect(await prod.querySandboxExtensionConfig('mySbx')).to.be.undefined;
      });

      it('rethrows other errors', async () => {
        queryStub.rejects(Object.assign(new Error('Session expired or invalid'), { name: 'INVALID_SESSION_ID' }));

        try {
          await shouldThrow(prod.querySandboxExtensionConfig('mySbx'));
        } catch (e) {
          expect((e as Error).name).to.equal('INVALID_SESSION_ID');
        }
      });
    });

    describe('querySandboxInfo', () => {
      const sandboxInfoRecord: SandboxInfo = {
        Id: '0GQB0000000TVobOAG',
        IsDeleted: false,
        CreatedDate: '2023-06-16T18:35:47.000+0000',
        CreatedById: '005B0000004TiUpIAK',
        LastModifiedDate: '2023-09-27T20:50:26.000+0000',
        LastModifiedById: '005B0000004TiUpIAK',
        SandboxName: 'mySbx',
        LicenseType: 'DEVELOPER',
        HistoryDays: 0,
        CopyChatter: false,
        AutoActivate: true,
      };

      let queryStub: SinonStub;

      beforeEach(() => {
        queryStub = stubMethod($$.SANDBOX, prod.getConnection().tooling, 'query');
      });

      it('queries SandboxInfo including PostCopyConfig on orgs that support the field', async () => {
        queryStub.resolves({ records: [sandboxInfoRecord] });

        const result = await prod.querySandboxInfo({ name: 'mySbx' });

        expect(queryStub.calledOnce).to.be.true;
        expect(queryStub.firstCall.firstArg).to.include('PostCopyConfig');
        expect(queryStub.firstCall.firstArg).to.include("SandboxName='mySbx'");
        expect(result).to.deep.equal(sandboxInfoRecord);
      });

      it('does not query ExtensionConfig, so older orgs and refresh are unaffected', async () => {
        queryStub.resolves({ records: [sandboxInfoRecord] });

        await prod.querySandboxInfo({ name: 'mySbx' });

        expect(queryStub.firstCall.firstArg).to.not.include('ExtensionConfig');
      });

      it('retries without PostCopyConfig when the org rejects the field with INVALID_FIELD', async () => {
        const invalidFieldErr = Object.assign(new Error("No such column 'PostCopyConfig' on entity 'SandboxInfo'."), {
          name: 'INVALID_FIELD',
        });
        queryStub.onFirstCall().rejects(invalidFieldErr);
        queryStub.onSecondCall().resolves({ records: [sandboxInfoRecord] });

        const result = await prod.querySandboxInfo({ name: 'mySbx' });

        expect(queryStub.calledTwice).to.be.true;
        expect(queryStub.firstCall.firstArg).to.include('PostCopyConfig');
        expect(queryStub.secondCall.firstArg).to.not.include('PostCopyConfig');
        expect(queryStub.secondCall.firstArg).to.include("SandboxName='mySbx'");
        expect(result).to.deep.equal(sandboxInfoRecord);
      });
    });
  });

  describe('org edition detection', () => {
    it('calls updateLocalInformation during Org.create when orgEdition is missing', async () => {
      $$.setConfigStubContents('AuthInfoConfig', { contents: { tracksSource: true } });
      const querySpy = stubMethod($$.SANDBOX, Connection.prototype, 'singleRecordQuery').resolves({
        Name: 'Test Org',
        InstanceName: 'NA999',
        IsSandbox: false,
        TrialExpirationDate: null,
        NamespacePrefix: null,
        OrganizationType: 'Developer Edition',
      });
      const org = await Org.create({ aliasOrUsername: testData.username });
      expect(querySpy.called).to.be.true;
      expect(org.getField(Org.Fields.ORG_EDITION)).to.eq('Developer Edition');
    });

    it('does not call updateLocalInformation during Org.create when orgEdition is already present', async () => {
      $$.setConfigStubContents('AuthInfoConfig', {
        contents: { tracksSource: true, orgEdition: 'Enterprise Edition', namespacePrefix: null },
      });
      const querySpy = stubMethod($$.SANDBOX, Connection.prototype, 'singleRecordQuery').resolves({});
      const org = await Org.create({ aliasOrUsername: testData.username });
      expect(querySpy.called).to.be.false;
      expect(org.getField(Org.Fields.ORG_EDITION)).to.eq('Enterprise Edition');
    });

    it('fetches namespacePrefix when orgEdition is memoized but namespacePrefix is undefined', async () => {
      $$.setConfigStubContents('AuthInfoConfig', {
        contents: { tracksSource: true, orgEdition: 'Enterprise Edition' },
      });
      const querySpy = stubMethod($$.SANDBOX, Connection.prototype, 'singleRecordQuery').resolves({
        Name: 'Test Org',
        InstanceName: 'NA999',
        IsSandbox: false,
        TrialExpirationDate: null,
        NamespacePrefix: 'myNs',
        OrganizationType: 'Enterprise Edition',
      });
      const org = await Org.create({ aliasOrUsername: testData.username });
      expect(querySpy.called).to.be.true;
      expect(org.getField(Org.Fields.NAMESPACE_PREFIX)).to.eq('myNs');
      expect(org.getField(Org.Fields.ORG_EDITION)).to.eq('Enterprise Edition');
    });

    it('persists a non-null namespacePrefix without overwriting orgEdition', async () => {
      $$.setConfigStubContents('AuthInfoConfig', {
        contents: { tracksSource: true, orgEdition: 'Developer Edition' },
      });
      const querySpy = stubMethod($$.SANDBOX, Connection.prototype, 'singleRecordQuery').resolves({
        Name: 'Test Org',
        InstanceName: 'NA999',
        IsSandbox: false,
        TrialExpirationDate: null,
        NamespacePrefix: 'pkg1',
        OrganizationType: 'Developer Edition',
      });
      const org = await Org.create({ aliasOrUsername: testData.username });
      expect(querySpy.called).to.be.true;
      expect(org.getField(Org.Fields.NAMESPACE_PREFIX)).to.eq('pkg1');
      expect(org.getField(Org.Fields.ORG_EDITION)).to.eq('Developer Edition');
    });

    it('does not re-query once namespacePrefix is memoized with a non-null value', async () => {
      $$.setConfigStubContents('AuthInfoConfig', {
        contents: { tracksSource: true, orgEdition: 'Enterprise Edition', namespacePrefix: 'alreadySet' },
      });
      const querySpy = stubMethod($$.SANDBOX, Connection.prototype, 'singleRecordQuery').resolves({});
      const org = await Org.create({ aliasOrUsername: testData.username });
      expect(querySpy.called).to.be.false;
      expect(org.getField(Org.Fields.NAMESPACE_PREFIX)).to.eq('alreadySet');
    });

    it('Org.create succeeds even if updateLocalInformation throws', async () => {
      $$.setConfigStubContents('AuthInfoConfig', { contents: { tracksSource: true } });
      stubMethod($$.SANDBOX, Connection.prototype, 'singleRecordQuery').rejects(new Error('org unreachable'));
      const org = await Org.create({ aliasOrUsername: testData.username });
      expect(org.getField(Org.Fields.ORG_EDITION)).to.be.undefined;
    });
  });

  describe('source tracking detection', () => {
    it('orgs with property return the property', async () => {
      $$.setConfigStubContents('AuthInfoConfig', { contents: { tracksSource: false } });
      const org = await Org.create({ aliasOrUsername: testData.username });
      const usesTracking = await org.tracksSource();
      expect(usesTracking).to.be.false;
    });

    it('scratch orgs without property return true', async () => {
      $$.setConfigStubContents('AuthInfoConfig', { contents: { isScratch: true } });
      const org = await Org.create({ aliasOrUsername: testData.username });
      const usesTracking = await org.tracksSource();
      expect(usesTracking).to.be.true;
    });

    it('prod orgs without property return false', async () => {
      $$.setConfigStubContents('AuthInfoConfig', { contents: { isScratch: false } });
      const org = await Org.create({ aliasOrUsername: testData.username });
      stubMethod($$.SANDBOX, org, 'determineIfSandbox').resolves(false);
      stubMethod($$.SANDBOX, org, 'determineIfScratch').resolves(false);
      const usesTracking = await org.tracksSource();
      expect(usesTracking).to.be.false;
    });

    describe('sandboxes without property', () => {
      it('return true if they support tracking', async () => {
        $$.setConfigStubContents('AuthInfoConfig', { contents: { isScratch: false } });
        const org = await Org.create({ aliasOrUsername: testData.username });
        stubMethod($$.SANDBOX, org, 'determineIfScratch').resolves(false);
        stubMethod($$.SANDBOX, org, 'determineIfSandbox').resolves(true);
        stubMethod($$.SANDBOX, org, 'supportsSourceTracking').resolves(true);

        const usesTracking = await org.tracksSource();
        expect(usesTracking).to.be.true;
      });

      it("return false if they don't support tracking", async () => {
        $$.setConfigStubContents('AuthInfoConfig', { contents: { isScratch: false } });
        const org = await Org.create({ aliasOrUsername: testData.username });
        stubMethod($$.SANDBOX, org, 'determineIfScratch').resolves(false);
        stubMethod($$.SANDBOX, org, 'determineIfSandbox').resolves(true);
        stubMethod($$.SANDBOX, org, 'supportsSourceTracking').resolves(false);

        const usesTracking = await org.tracksSource();
        expect(usesTracking).to.be.false;
      });
    });
  });
});
