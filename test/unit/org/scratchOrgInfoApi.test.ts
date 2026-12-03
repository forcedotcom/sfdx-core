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

import * as sinon from 'sinon';
import { assert, expect } from 'chai';
import { Duration, env } from '@salesforce/kit';
import { stubMethod } from '@salesforce/ts-sinon';
import { Org } from '../../../src/org/org';
import { Connection } from '../../../src/org/connection';
import { AuthInfo } from '../../../src/org/authInfo';
import { shouldThrow } from '../../../src/testSetup';
import { MyDomainResolver } from '../../../src/status/myDomainResolver';
import SettingsGenerator from '../../../src/org/scratchOrgSettingsGenerator';
import * as mockForStandaloneFunctions from '../../../src/org/scratchOrgInfoApi';
import {
  authorizeScratchOrg,
  deploySettings,
  pollForScratchOrgInfo,
  requestScratchOrgCreation,
  resolveUrl,
} from '../../../src/org/scratchOrgInfoApi';
import { ScratchOrgInfo } from '../../../src/org/scratchOrgTypes';
import { Messages } from '../../../src/messages';
import { SfError } from '../../../src/sfError';

Messages.importMessagesDirectory(__dirname);
const messages = Messages.loadMessages('@salesforce/core', 'scratchOrgInfoApi');
const errorCodesMessages = Messages.loadMessages('@salesforce/core', 'scratchOrgErrorCodes');

const scratchOrgInfoId = '2SRK0000001QZxF';
const TEMPLATE_SCRATCH_ORG_INFO: ScratchOrgInfo = {
  LoginUrl: 'https://scratch-org-info-login-url.salesforce.com',
  Snapshot: '1234',
  AuthCode: '1234',
  Status: 'New',
  SignupEmail: 'sfdx-cli@salesforce.com',
  SignupUsername: 'sfdx-cli',
  Username: 'sfdx-cli',
  SignupInstance: 'CS51',
};

describe('requestScratchOrgCreation', () => {
  const sandbox = sinon.createSandbox();
  const connectionStub = sinon.createStubInstance(Connection);
  let isDevHubStub: sinon.SinonStub;
  let hubOrg: Org;
  let settings: SettingsGenerator;

  beforeEach(() => {
    stubMethod(sandbox, Org, 'create').resolves(Org.prototype);
    // @ts-expect-error partial type returned
    connectionStub.sobject.withArgs('ScratchOrgInfo').returns({
      create: sinon.stub().resolves(true),
    });
    stubMethod(sandbox, Org.prototype, 'getConnection').returns(connectionStub);
    hubOrg = new Org({});
    settings = new SettingsGenerator();
    isDevHubStub = stubMethod(sandbox, hubOrg, 'isDevHubOrg').returns(true);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('requestScratchOrgCreation tests basic ScratchOrgInfo object with all fields included', async () => {
    const error = new Error('MyError');
    error.name = 'NamedOrgNotFoundError';
    stubMethod(sandbox, AuthInfo, 'create').rejects(error);
    const result = await requestScratchOrgCreation(hubOrg, TEMPLATE_SCRATCH_ORG_INFO, settings);
    expect(result).to.be.true;
  });

  it('requestScratchOrgCreation throws when HubOrg is not a DevHub', async () => {
    isDevHubStub.returns(false);
    sandbox.stub(hubOrg, 'getOrgId').returns('00D530000008eXXXXX');
    try {
      await requestScratchOrgCreation(hubOrg, TEMPLATE_SCRATCH_ORG_INFO, settings);
      assert.fail('Should have thrown');
    } catch (error) {
      expect((error as Error).message).to.equal(
        messages.getMessage('hubOrgIsNotDevHub', [hubOrg.getUsername(), hubOrg.getOrgId()])
      );
    }
  });

  it('requestScratchOrgCreation no username field in scratchOrgRequest', async () => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { Username, ...scratchOrgRequest } = { ...TEMPLATE_SCRATCH_ORG_INFO };
    const result = await requestScratchOrgCreation(hubOrg, scratchOrgRequest as ScratchOrgInfo, settings);
    expect(result).to.be.true;
  });

  it('requestScratchOrgCreation no username field in scratchOrgRequest is empty', async () => {
    // @ts-expect-error - undefined not assignable
    const scratchOrgRequest: ScratchOrgInfo = { ...TEMPLATE_SCRATCH_ORG_INFO, Username: undefined };
    const result = await requestScratchOrgCreation(hubOrg, scratchOrgRequest, settings);
    expect(result).to.be.true;
  });

  it('requestScratchOrgCreation user exists', async () => {
    stubMethod(sandbox, AuthInfo, 'create').resolves();
    try {
      await shouldThrow(requestScratchOrgCreation(hubOrg, TEMPLATE_SCRATCH_ORG_INFO, settings));
    } catch (error) {
      expect(error).to.exist;
      expect((error as Error).message).to.include(errorCodesMessages.getMessage('C-1007'));
    }
  });

  it('requestScratchOrgCreation Error AuthInfo.create fails with NamedOrgNotFound and sobject fails too', async () => {
    const err = new Error('MyError');
    err.name = 'NamedOrgNotFoundError';
    stubMethod(sandbox, AuthInfo, 'create').rejects(err);
    // @ts-expect-error - type partial mismatch
    connectionStub.sobject.withArgs('ScratchOrgInfo').returns({
      create: sinon.stub().rejects(new Error('MyCreateError')),
    });
    try {
      await shouldThrow(requestScratchOrgCreation(hubOrg, TEMPLATE_SCRATCH_ORG_INFO, settings));
    } catch (error) {
      expect(error).to.exist;
      expect((error as Error).message).to.include('MyCreateError');
    }
  });

  it('requestScratchOrgCreation AuthInfo.create fails', async () => {
    const err = new Error('MyError');
    stubMethod(sandbox, AuthInfo, 'create').rejects(err);
    // @ts-expect-error - type partial mismatch
    connectionStub.sobject.withArgs('ScratchOrgInfo').returns({
      create: sinon.stub().rejects(),
    });

    try {
      await shouldThrow(requestScratchOrgCreation(hubOrg, TEMPLATE_SCRATCH_ORG_INFO, settings));
    } catch (error) {
      expect(error).to.exist;
      expect((error as Error).message).to.include('MyError');
    }
  });

  it('requestScratchOrgCreation sobject().create fails with REQUIRED_FIELD_MISSING', async () => {
    const err = new Error('MyError');
    err.name = 'NamedOrgNotFoundError';
    stubMethod(sandbox, AuthInfo, 'create').rejects(err);
    const jsForceError = {
      ...new Error('JsForce-Error'),
      errorCode: 'REQUIRED_FIELD_MISSING',
      fields: ['error-field'],
    };

    // @ts-expect-error - type partial mismatch
    connectionStub.sobject.withArgs('ScratchOrgInfo').returns({
      create: sinon.stub().rejects(jsForceError),
    });

    try {
      await shouldThrow(requestScratchOrgCreation(hubOrg, TEMPLATE_SCRATCH_ORG_INFO, settings));
    } catch (error) {
      const e = error as SfError;
      expect(e).to.exist;
      expect(e).to.have.property('message');
      expect(e.message).to.include(messages.getMessage('SignupFieldsMissingError', [jsForceError.fields.toString()]));
    }
  });

  it('requestScratchOrgCreation has SignupDuplicateSettingsSpecifiedError', async () => {
    const err = new Error('MyError');
    err.name = 'NamedOrgNotFound';
    stubMethod(sandbox, AuthInfo, 'create').rejects(err);

    const s = { a: 'b' };
    const scratchDef = {
      ...TEMPLATE_SCRATCH_ORG_INFO,
      settings: s,
      orgPreferences: {
        preference: true,
      },
    } as unknown as ScratchOrgInfo;

    await settings.extract(scratchDef);
    try {
      await shouldThrow(requestScratchOrgCreation(hubOrg, scratchDef, settings));
    } catch (error) {
      if (!(error instanceof SfError)) {
        expect.fail('should have thrown SfError');
      }
      expect(error).to.exist;
      expect(error).to.include.keys(['cause', 'name', 'actions', 'exitCode']);
      expect((error as Error).toString()).to.include('SignupDuplicateSettingsSpecifiedError');
    }
  });

  it('requestScratchOrgCreation is DeprecatedPrefFormat', async () => {
    const err = new Error('MyError');
    err.name = 'NamedOrgNotFound';
    stubMethod(sandbox, AuthInfo, 'create').rejects(err);

    const scratchDef = {
      ...TEMPLATE_SCRATCH_ORG_INFO,
      orgPreferences: {
        preference: true,
      },
    } as unknown as ScratchOrgInfo;
    await settings.extract(scratchDef);
    try {
      await shouldThrow(requestScratchOrgCreation(hubOrg, scratchDef, settings));
    } catch (error) {
      if (!(error instanceof SfError)) {
        expect.fail('should have thrown SfError');
      }
      expect(error).to.exist;
      expect(error).to.include.keys(['cause', 'name', 'actions', 'exitCode']);
      expect((error as Error).toString()).to.include(messages.getMessage('DeprecatedPrefFormat'));
    }
  });
});

describe('requestScratchOrgCreation', () => {
  const sandbox = sinon.createSandbox();
  const scratchOrgAuthInfoStub = sinon.createStubInstance(AuthInfo);
  const orgSettingsStub = sinon.createStubInstance(SettingsGenerator);
  const myDomainResolverStub = sinon.createStubInstance(MyDomainResolver);
  const apiVersion = '53.0';
  const scratchOrg = new Org({});

  beforeEach(() => {
    stubMethod(sandbox, MyDomainResolver, 'create').returns(myDomainResolverStub);
    stubMethod(sandbox, Org.prototype, 'getConnection').returns(Connection.prototype);
    stubMethod(sandbox, mockForStandaloneFunctions, 'updateRevisionCounterToZero').resolves();
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('requestScratchOrgCreation happy path', async () => {
    orgSettingsStub.hasSettings.returns(true);
    orgSettingsStub.createDeploy.resolves();
    orgSettingsStub.deploySettingsViaFolder.withArgs(scratchOrg, apiVersion).resolves();
    scratchOrgAuthInfoStub.getFields.returns({
      instanceUrl: 'https://my-org.salesforce.com',
    });
    myDomainResolverStub.resolve.resolves();
    const [authInfo] = await Promise.all([
      resolveUrl(scratchOrgAuthInfoStub),
      deploySettings(scratchOrg, orgSettingsStub, apiVersion),
    ]);
    expect(authInfo).to.equal(scratchOrgAuthInfoStub);
  });

  it('requestScratchOrgCreation does not have settings', async () => {
    orgSettingsStub.hasSettings.returns(false);
    orgSettingsStub.createDeploy.resolves();
    orgSettingsStub.deploySettingsViaFolder.withArgs(scratchOrg, apiVersion).resolves();
    scratchOrgAuthInfoStub.getFields.returns({
      instanceUrl: 'https://my-org.salesforce.com',
    });
    myDomainResolverStub.resolve.resolves();
    const [authInfo] = await Promise.all([
      resolveUrl(scratchOrgAuthInfoStub),
      deploySettings(scratchOrg, orgSettingsStub, apiVersion),
    ]);
    expect(authInfo).to.equal(scratchOrgAuthInfoStub);
  });

  it('requestScratchOrgCreation createDeploy fails', async () => {
    orgSettingsStub.hasSettings.returns(true);
    orgSettingsStub.createDeploy.rejects(new Error('MyError'));
    try {
      await shouldThrow(deploySettings(scratchOrg, orgSettingsStub, apiVersion));
    } catch (error) {
      expect(error).to.exist;
      expect((error as Error).message).to.include('MyError');
    }
  });

  it('requestScratchOrgCreation cant resolve loginUrl', async () => {
    orgSettingsStub.hasSettings.returns(false);
    orgSettingsStub.createDeploy.resolves();
    orgSettingsStub.deploySettingsViaFolder.withArgs(scratchOrg, apiVersion).resolves();
    scratchOrgAuthInfoStub.getFields.returns({
      instanceUrl: 'https://my-org.salesforce.com',
    });
    myDomainResolverStub.resolve.rejects(new Error('MyError'));
    try {
      await shouldThrow(resolveUrl(scratchOrgAuthInfoStub));
    } catch (error) {
      expect(error).to.exist;
      expect((error as Error).message).to.include('MyError');
    }
  });

  it('requestScratchOrgCreation cant resolve loginUrl with MyDomainResolverTimeoutError', async () => {
    orgSettingsStub.hasSettings.returns(false);
    orgSettingsStub.createDeploy.resolves();
    orgSettingsStub.deploySettingsViaFolder.withArgs(scratchOrg, apiVersion).resolves();
    const fields = {
      instanceUrl: 'https://my-org.salesforce.com',
      orgId: 'MyOrg',
      username: 'PlatformCLI',
    };
    scratchOrgAuthInfoStub.getFields.returns(fields);
    const networkError = new Error('MyError');
    networkError.name = 'MyDomainResolverTimeoutError';
    myDomainResolverStub.resolve.rejects(networkError);
    try {
      await shouldThrow(resolveUrl(scratchOrgAuthInfoStub));
    } catch (error) {
      expect(error).to.exist;
      assert(error instanceof SfError);
      expect(error.data).to.have.keys(['orgId', 'username', 'instanceUrl']);
      expect(error.data).to.deep.equal(fields);
    }
  });

  it('requestScratchOrgCreation AuthInfo.getFields returns undefined instanceUrl', async () => {
    orgSettingsStub.hasSettings.returns(true);
    orgSettingsStub.createDeploy.resolves();
    orgSettingsStub.deploySettingsViaFolder.withArgs(scratchOrg, apiVersion).resolves();
    scratchOrgAuthInfoStub.getFields.returns({
      instanceUrl: undefined,
    });
    myDomainResolverStub.resolve.resolves();
    try {
      await shouldThrow(resolveUrl(scratchOrgAuthInfoStub));
    } catch (error) {
      expect(error).to.exist;
      expect((error as SfError).data).to.have.keys(['orgId', 'username', 'instanceUrl']);
    }
  });
});

describe('pollForScratchOrgInfo', () => {
  const sandbox = sinon.createSandbox();
  const username = 'PlatformCLI';
  const hubOrg = new Org({});
  const connectionStub = sinon.createStubInstance(Connection);
  const orgId = '00D123456789012345';
  beforeEach(() => {
    stubMethod(sandbox, Org, 'create').resolves(Org.prototype);
    stubMethod(sandbox, Org.prototype, 'getConnection').returns(connectionStub);
    stubMethod(sandbox, Org.prototype, 'getUsername').returns(username);
    stubMethod(sandbox, Org.prototype, 'getOrgId').returns(orgId);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('pollForScratchOrgInfo return Status: Active', async () => {
    const retrieve = {
      Status: 'Active',
      Id: scratchOrgInfoId,
    };
    // @ts-expect-error - type partial mismatch
    connectionStub.sobject.withArgs('ScratchOrgInfo').returns({
      retrieve: sinon.stub().withArgs(scratchOrgInfoId).resolves(retrieve),
    });
    const result = await pollForScratchOrgInfo(hubOrg, scratchOrgInfoId);
    expect(result).to.deep.equal(retrieve);
  });

  it('pollForScratchOrgInfo return Status: Error', async () => {
    const retrieve = {
      Status: 'Error',
      Id: scratchOrgInfoId,
    };
    // @ts-expect-error - type partial mismatch
    connectionStub.sobject.withArgs('ScratchOrgInfo').returns({
      retrieve: sinon.stub().withArgs(scratchOrgInfoId).resolves(retrieve),
    });
    try {
      await shouldThrow(pollForScratchOrgInfo(hubOrg, scratchOrgInfoId));
    } catch (error) {
      expect(error).to.exist;
      expect((error as Error).message).to.include(
        errorCodesMessages.getMessage('SignupFailedUnknownError', [scratchOrgInfoId, username]),
        'signupFailedUnknown'
      );
    }
  });

  it('pollForScratchOrgInfo keeps polling until Active', async () => {
    const creating = {
      Status: 'Creating',
      Id: scratchOrgInfoId,
    };
    const active = {
      Status: 'Active',
      Id: scratchOrgInfoId,
    };
    // @ts-expect-error - type partial mismatch
    connectionStub.sobject.withArgs('ScratchOrgInfo').returns({
      retrieve: sinon.stub().withArgs(scratchOrgInfoId).onCall(0).resolves(creating).onCall(1).resolves(active),
    });
    const result = await pollForScratchOrgInfo(hubOrg, scratchOrgInfoId);
    expect(result).to.deep.equal(active);
  });

  it('pollForScratchOrgInfo retrieve rejects with timeout', async () => {
    const timeout = Duration.milliseconds(150);
    // @ts-expect-error - type partial mismatch
    connectionStub.sobject.withArgs('ScratchOrgInfo').returns({
      retrieve: sinon.stub().withArgs(scratchOrgInfoId).rejects(new Error('MyError')),
    });
    try {
      await shouldThrow(pollForScratchOrgInfo(hubOrg, scratchOrgInfoId, timeout));
    } catch (error) {
      expect(error).to.exist;
      expect((error as Error).name).to.include('ScratchOrgInfoTimeoutError');
    }
  });

  it('pollForScratchOrgInfo should tolerate network errors', async () => {
    const retrieve = {
      Id: scratchOrgInfoId,
      Status: 'Active',
    };
    const timeout = Duration.milliseconds(3000);
    // @ts-expect-error - type partial mismatch
    connectionStub.sobject.withArgs('ScratchOrgInfo').returns({
      retrieve: sinon
        .stub()
        .withArgs(scratchOrgInfoId)
        .onCall(0)
        .rejects(new Error('ETIMEDOUT'))
        .onCall(1)
        .rejects(new Error('ENOTFOUND'))
        .onCall(2)
        .resolves(retrieve),
    });
    const result = await pollForScratchOrgInfo(hubOrg, scratchOrgInfoId, timeout);
    expect(result).to.deep.equal(retrieve);
  });
});

describe('authorizeScratchOrg', () => {
  const sandbox = sinon.createSandbox();
  const hubOrgStub = sinon.createStubInstance(Org);
  const connectionStub = sinon.createStubInstance(Connection);
  const privateKey = '12345';
  const username = 'PlatformCLI';
  const authInfo = {
    save: sinon.stub().resolves(),
  };
  let authInfoStub: sinon.SinonStub;
  beforeEach(() => {
    authInfoStub = stubMethod(sandbox, AuthInfo, 'create').resolves(authInfo);
    stubMethod(sandbox, AuthInfo.prototype, 'save').resolves();
    connectionStub.getAuthInfoFields.returns({
      privateKey,
    });
    hubOrgStub.getConnection.returns(connectionStub);
    hubOrgStub.getUsername.returns(username);
  });

  afterEach(() => {
    env.unset('SFDX_CLIENT_SECRET');
    delete process.env.SF_SCRATCH_SIGNUP_CONNECTED_APP;
    sandbox.restore();
  });

  it('authorizeScratchOrg uses auth code exchange when SF_SCRATCH_SIGNUP_CONNECTED_APP is set', async () => {
    hubOrgStub.isDevHubOrg.returns(true);
    process.env.SF_SCRATCH_SIGNUP_CONNECTED_APP = 'PlatformCLI';

    const result = await authorizeScratchOrg({
      scratchOrgInfoComplete: TEMPLATE_SCRATCH_ORG_INFO,
      hubOrg: hubOrgStub,
    });

    expect(result).to.be.equal(authInfo);
    expect(authInfoStub.firstCall.args[0]).to.deep.equal({
      username: TEMPLATE_SCRATCH_ORG_INFO.SignupUsername,
      parentUsername: username,
      oauth2Options: {
        loginUrl: `https://${TEMPLATE_SCRATCH_ORG_INFO.SignupInstance}.salesforce.com`,
        redirectUri: undefined,
        authCode: TEMPLATE_SCRATCH_ORG_INFO.AuthCode,
      },
    });
  });

  it('authorizeScratchOrg basic', async () => {
    hubOrgStub.isDevHubOrg.returns(true);
    const result = await authorizeScratchOrg({
      scratchOrgInfoComplete: TEMPLATE_SCRATCH_ORG_INFO,
      hubOrg: hubOrgStub,
    });

    expect(result).to.be.equal(authInfo);
    expect(authInfoStub.firstCall.args[0]).to.deep.equal({
      username: TEMPLATE_SCRATCH_ORG_INFO.SignupUsername,
      parentUsername: username,
      oauth2Options: {
        loginUrl: `https://${TEMPLATE_SCRATCH_ORG_INFO.SignupInstance}.salesforce.com`,
        privateKeyFile: privateKey,
      },
    });
  });

  it('authorizeScratchOrg with signupTargetLoginUrl', async () => {
    const signupTargetLoginUrl = 'http://signup-target-login-url.salesforce.com';
    hubOrgStub.isDevHubOrg.returns(true);
    const result = await authorizeScratchOrg({
      scratchOrgInfoComplete: TEMPLATE_SCRATCH_ORG_INFO,
      hubOrg: hubOrgStub,
      signupTargetLoginUrl,
    });

    expect(result).to.be.equal(authInfo);
    expect(authInfoStub.firstCall.args[0]).to.deep.equal({
      username: TEMPLATE_SCRATCH_ORG_INFO.SignupUsername,
      parentUsername: username,
      oauth2Options: {
        loginUrl: signupTargetLoginUrl,
        privateKeyFile: privateKey,
      },
    });
  });

  it('authorizeScratchOrg with SignupInstance = utf8', async () => {
    const hubOrgLoginUrl = 'https://hub-org-login-url.salesforce.com';
    hubOrgStub.isDevHubOrg.returns(true);
    hubOrgStub.getField.withArgs(Org.Fields.LOGIN_URL).returns(hubOrgLoginUrl);
    const scratchOrgInfoComplete = Object.assign({}, TEMPLATE_SCRATCH_ORG_INFO, {
      SignupInstance: 'utf8',
    });
    const result = await authorizeScratchOrg({
      scratchOrgInfoComplete,
      hubOrg: hubOrgStub,
    });

    expect(result).to.be.equal(authInfo);
    expect(authInfoStub.firstCall.args[0]).to.deep.equal({
      username: TEMPLATE_SCRATCH_ORG_INFO.SignupUsername,
      parentUsername: username,
      oauth2Options: {
        loginUrl: hubOrgLoginUrl,
        privateKeyFile: privateKey,
      },
    });
  });

  it('authorizeScratchOrg with SignupInstance ends with s', async () => {
    hubOrgStub.isDevHubOrg.returns(true);
    const scratchOrgInfoComplete = Object.assign({}, TEMPLATE_SCRATCH_ORG_INFO, {
      SignupInstance: 'BEES',
    });
    const result = await authorizeScratchOrg({
      scratchOrgInfoComplete,
      hubOrg: hubOrgStub,
    });

    expect(result).to.be.equal(authInfo);
    expect(authInfoStub.firstCall.args[0]).to.deep.equal({
      username: TEMPLATE_SCRATCH_ORG_INFO.SignupUsername,
      parentUsername: username,
      oauth2Options: {
        loginUrl: TEMPLATE_SCRATCH_ORG_INFO.LoginUrl,
        privateKeyFile: privateKey,
      },
    });
  });

  it('authorizeScratchOrg isJwtFlow with SFDX_CLIENT_SECRET', async () => {
    hubOrgStub.isDevHubOrg.returns(true);
    const clientSecret = '1234-client-secret';
    env.setString('SFDX_CLIENT_SECRET', clientSecret);

    const result = await authorizeScratchOrg({
      scratchOrgInfoComplete: TEMPLATE_SCRATCH_ORG_INFO,
      hubOrg: hubOrgStub,
    });

    expect(result).to.be.equal(authInfo);
    expect(authInfoStub.firstCall.args[0]).to.deep.equal({
      username: TEMPLATE_SCRATCH_ORG_INFO.SignupUsername,
      parentUsername: username,
      oauth2Options: {
        loginUrl: `https://${TEMPLATE_SCRATCH_ORG_INFO.SignupInstance}.salesforce.com`,
        clientSecret,
        redirectUri: undefined,
        authCode: TEMPLATE_SCRATCH_ORG_INFO.AuthCode,
      },
    });
  });

  it('authorizeScratchOrg not isJwtFlow and clientSecret', async () => {
    hubOrgStub.isDevHubOrg.returns(true);
    const clientSecret = '1234';
    connectionStub.getAuthInfoFields.returns({
      privateKey: undefined,
    });

    const result = await authorizeScratchOrg({
      scratchOrgInfoComplete: TEMPLATE_SCRATCH_ORG_INFO,
      hubOrg: hubOrgStub,
      clientSecret,
    });

    expect(result).to.be.equal(authInfo);
    expect(authInfoStub.firstCall.args[0]).to.deep.equal({
      username: TEMPLATE_SCRATCH_ORG_INFO.SignupUsername,
      parentUsername: username,
      oauth2Options: {
        loginUrl: `https://${TEMPLATE_SCRATCH_ORG_INFO.SignupInstance}.salesforce.com`,
        clientSecret,
        redirectUri: undefined,
        authCode: TEMPLATE_SCRATCH_ORG_INFO.AuthCode,
      },
    });
  });

  it('authorizeScratchOrg not isJwtFlow no clientSecret', async () => {
    hubOrgStub.isDevHubOrg.returns(true);
    connectionStub.getAuthInfoFields.returns({
      privateKey: undefined,
    });

    const result = await authorizeScratchOrg({
      scratchOrgInfoComplete: TEMPLATE_SCRATCH_ORG_INFO,
      hubOrg: hubOrgStub,
    });

    expect(result).to.be.equal(authInfo);
    expect(authInfoStub.firstCall.args[0]).to.deep.equal({
      username: TEMPLATE_SCRATCH_ORG_INFO.SignupUsername,
      parentUsername: username,
      oauth2Options: {
        loginUrl: `https://${TEMPLATE_SCRATCH_ORG_INFO.SignupInstance}.salesforce.com`,
        redirectUri: undefined,
        authCode: TEMPLATE_SCRATCH_ORG_INFO.AuthCode,
      },
    });
  });

  it('authorizeScratchOrg not DevHub with retry', async () => {
    hubOrgStub.isDevHubOrg.returns(false);
    hubOrgStub.determineIfDevHubOrg.withArgs(true).resolves();

    const result = await authorizeScratchOrg({
      scratchOrgInfoComplete: TEMPLATE_SCRATCH_ORG_INFO,
      hubOrg: hubOrgStub,
      retry: 2,
    });

    expect(result).to.be.equal(authInfo);
    expect(authInfoStub.firstCall.args[0]).to.deep.equal({
      username: TEMPLATE_SCRATCH_ORG_INFO.SignupUsername,
      parentUsername: username,
      oauth2Options: {
        loginUrl: `https://${TEMPLATE_SCRATCH_ORG_INFO.SignupInstance}.salesforce.com`,
        privateKeyFile: privateKey,
      },
    });
  });

  it('authorizeScratchOrg retrying with ScratchOrgInfo.LoginUrl', async () => {
    hubOrgStub.isDevHubOrg.returns(true);
    authInfoStub.restore();
    authInfoStub = stubMethod(sandbox, AuthInfo, 'create');
    authInfoStub.onFirstCall().throws(Error('failed oauth using SignupInstance LoginUrl'));
    authInfoStub.onSecondCall().resolves(authInfo);
    const result = await authorizeScratchOrg({
      scratchOrgInfoComplete: TEMPLATE_SCRATCH_ORG_INFO,
      hubOrg: hubOrgStub,
    });

    expect(result).to.be.equal(authInfo);
    expect(authInfoStub.callCount).to.equal(2, 'AuthInfo.create() should have been called twice');
    expect(authInfoStub.firstCall.args[0]).to.deep.equal({
      username: TEMPLATE_SCRATCH_ORG_INFO.SignupUsername,
      parentUsername: username,
      oauth2Options: {
        loginUrl: `https://${TEMPLATE_SCRATCH_ORG_INFO.SignupInstance}.salesforce.com`,
        privateKeyFile: privateKey,
      },
    });
    expect(authInfoStub.secondCall.args[0]).to.deep.equal({
      username: TEMPLATE_SCRATCH_ORG_INFO.SignupUsername,
      parentUsername: username,
      oauth2Options: {
        loginUrl: TEMPLATE_SCRATCH_ORG_INFO.LoginUrl,
        privateKeyFile: privateKey,
      },
    });
  });

  it('authorizeScratchOrg retry fails and timeouts', async () => {
    authInfoStub.restore();
    stubMethod(sandbox, AuthInfo, 'create').rejects(new Error('MyError'));
    env.setNumber('SFDX_JWT_AUTH_RETRY_TIMEOUT', 1);
    hubOrgStub.isDevHubOrg.returns(true);

    try {
      await shouldThrow(
        authorizeScratchOrg({
          scratchOrgInfoComplete: TEMPLATE_SCRATCH_ORG_INFO,
          hubOrg: hubOrgStub,
          retry: 2,
        })
      );
    } catch (error) {
      if (!(error instanceof Error)) {
        expect.fail('should have thrown SfError');
      }
      expect(error).to.exist;
      expect(error.toString()).to.include('Timeout');
    }
  });

  describe('DPoP', () => {
    it("leaves the DPoP mode to AuthInfo and never passes the Dev Hub's DPoP key reference", async () => {
      hubOrgStub.isDevHubOrg.returns(true);
      connectionStub.getAuthInfoFields.returns({ privateKey, dpopKeyReference: 'hub-key-reference' });

      await authorizeScratchOrg({ scratchOrgInfoComplete: TEMPLATE_SCRATCH_ORG_INFO, hubOrg: hubOrgStub });

      const [options] = authInfoStub.firstCall.args as [AuthInfo.Options];
      expect(options).to.include({ parentUsername: username });
      expect(options).to.not.have.property('dpop');
      expect(options).to.not.have.property('dpopKey');
      expect(options.oauth2Options).to.not.have.property('dpopKeyReference');
    });

    it("doesn't retry a login that the app rejects for DPoP the parent org doesn't use", async () => {
      hubOrgStub.isDevHubOrg.returns(true);
      authInfoStub.restore();
      const dpopRequired = Object.assign(new Error('requires DPoP'), { name: 'DpopRequiredForChildOrgError' });
      authInfoStub = stubMethod(sandbox, AuthInfo, 'create').rejects(dpopRequired);
      // No LoginUrl, so there is no fallback login either.
      const scratchOrgInfoComplete = { ...TEMPLATE_SCRATCH_ORG_INFO, LoginUrl: '' };

      try {
        await shouldThrow(authorizeScratchOrg({ scratchOrgInfoComplete, hubOrg: hubOrgStub, retry: 3 }));
      } catch (error) {
        expect(error).to.equal(dpopRequired);
      }
      expect(authInfoStub.callCount).to.equal(1);
    });
  });
});
