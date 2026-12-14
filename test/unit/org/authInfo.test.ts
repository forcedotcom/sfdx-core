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

/* eslint-disable camelcase */
/* eslint-disable @typescript-eslint/ban-types */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */

import pathImport from 'node:path';
import dns from 'node:dns';
import jwt from 'jsonwebtoken';
import { env, includes } from '@salesforce/kit';
import { spyMethod, stubMethod } from '@salesforce/ts-sinon';
import { AnyJson, ensureString, getJsonMap, JsonMap, toJsonMap } from '@salesforce/ts-types';
import { expect, config as chaiConfig } from 'chai';
import { Transport } from '@jsforce/jsforce-node/lib/transport';

import { OAuth2 } from '@jsforce/jsforce-node';
import { SinonSpy, SinonStub } from 'sinon';
import { Org } from '../../../src/org/org';
import * as determineOrgModule from '../../../src/org/determineOrg';
import { AuthFields, AuthInfo } from '../../../src/org/authInfo';
import { JwtOAuth2Config } from '../../../src/org/authInfo';
import { MockTestOrgData, shouldThrow, shouldThrowSync, TestContext } from '../../../src/testSetup';
import { OrgConfigProperties } from '../../../src/org/orgConfigProperties';
import { StateAggregator } from '../../../src/stateAggregator/stateAggregator';
import { AliasAccessor } from '../../../src/stateAggregator/accessors/aliasAccessor';
import { OrgAccessor } from '../../../src/stateAggregator/accessors/orgAccessor';
import * as fileLocking from '../../../src/util/fileLocking';
import { Crypto } from '../../../src/crypto/crypto';
import { Config } from '../../../src/config/config';
import { SfdcUrl } from '../../../src/util/sfdcUrl';
import * as suggestion from '../../../src/util/findSuggestion';
import { SfError } from '../../../src';

chaiConfig.truncateThreshold = 0;
class AuthInfoMockOrg extends MockTestOrgData {
  public privateKey = 'authInfoTest/jwt/server.key';
  public expirationDate = '12-02-20';
  public encryptedAccessToken = this.accessToken;
  public defaultConnectedAppInfo = {
    clientId: 'PlatformCLI',
    clientSecret: '',
  };

  public async getConfig(): Promise<AuthFields> {
    return {
      accessToken: this.accessToken,
      clientId: this.clientId,
      instanceUrl: this.instanceUrl,
      loginUrl: this.loginUrl,
      privateKey: this.privateKey,
      username: this.username,
      orgId: this.orgId,
      namespacePrefix: this.namespacePrefix,
    };
  }
}

describe('AuthInfo', () => {
  // Setup the test environment.
  const $$ = new TestContext();

  let testOrg: AuthInfoMockOrg;

  let postParamsStub: SinonStub;
  let orgAccessorReadSpy: SinonSpy;
  let authInfoStubs = {} as Record<string, SinonSpy | SinonStub>;

  // Walk an object deeply looking for the attribute name of clientSecret or values that contain the client secret
  // or decrypted refresh token.
  const walkAndSearchForSecrets = (obj: JsonMap, decryptedRefreshToken: string) => {
    const keys = Object.keys(obj);
    keys.forEach((key: string) => {
      const child = getJsonMap(obj, key);
      if (child) {
        walkAndSearchForSecrets(child, decryptedRefreshToken);
      }
      const keyUpper = key.toUpperCase();

      // If the key is likely a clientSecret "ish" attribute and the value is a string.
      // reminder:'clientSecretFn' is always legit.
      if (keyUpper.includes('SECRET') && keyUpper.includes('CLIENT') && obj[key]) {
        throw new Error('Key indicates client secret.');
      }

      if (includes(getJsonMap(obj, key), testOrg.defaultConnectedAppInfo.clientSecret)) {
        throw new Error(`Client secret present as value in object with key: ${key}`);
      }

      if (includes(getJsonMap(obj, key), decryptedRefreshToken)) {
        throw new Error(`Refresh token present as value in object with key: ${key}`);
      }
    });
  };

  const stubUserRequest = (
    userInfoResponse: JsonMap = {
      statusCode: 200,
      body: { preferred_username: testOrg.username, organization_id: testOrg.orgId },
    },
    userResponse: JsonMap = { statusCode: 200, body: { Username: testOrg.username.toUpperCase() } }
  ): SinonStub => {
    const userInfoResponseBody = {
      statusCode: userInfoResponse.statusCode,
      body: JSON.stringify(userInfoResponse.body),
    };
    const userResponseBody = {
      statusCode: userResponse.statusCode,
      body: JSON.stringify(userResponse.body),
    };
    // Stub on the request URL rather than call order: AuthInfo may also request the org's supported API versions.
    return stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').callsFake((req: { url: string }) => {
      if (req.url.includes('/oauth2/userinfo')) return Promise.resolve(userInfoResponseBody);
      if (req.url.endsWith('/services/data')) {
        return Promise.resolve({ statusCode: 200, body: JSON.stringify([{ version: '51.0' }]) });
      }
      // the ScratchOrgInfo query (determineIfDevHub) previously went unstubbed, which resolved to "not a dev hub"
      if (req.url.includes('/query?q=')) return Promise.resolve({ statusCode: 400, body: '[]' });
      return Promise.resolve(userResponseBody);
    });
  };

  beforeEach(async () => {
    testOrg = new AuthInfoMockOrg();

    postParamsStub = stubMethod($$.SANDBOX, OAuth2.prototype, '_postParams');

    orgAccessorReadSpy = spyMethod($$.SANDBOX, OrgAccessor.prototype, 'read');

    authInfoStubs = {
      initAuthOptions: spyMethod($$.SANDBOX, AuthInfo.prototype, 'initAuthOptions'),
      update: spyMethod($$.SANDBOX, AuthInfo.prototype, 'update'),
      authJwt: spyMethod($$.SANDBOX, AuthInfo.prototype, 'authJwt'),
      buildRefreshTokenConfig: spyMethod($$.SANDBOX, AuthInfo.prototype, 'buildRefreshTokenConfig'),
      exchangeToken: spyMethod($$.SANDBOX, AuthInfo.prototype, 'exchangeToken'),
    };
  });

  describe('Secret Tests', () => {
    let authInfo: AuthInfo;
    let decryptedRefreshToken: string;

    beforeEach(async () => {
      const oauth2Options = { authCode: testOrg.authcode, loginUrl: testOrg.loginUrl };
      const authResponse = {
        access_token: testOrg.accessToken,
        instance_url: testOrg.instanceUrl,
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
        refresh_token: testOrg.refreshToken,
      };

      // Stub the http requests (OAuth2.requestToken() and the request for the username)
      postParamsStub.resolves(authResponse);
      stubUserRequest();
      authInfo = await AuthInfo.create({ oauth2Options });

      // @ts-expect-error - undefined un-assignable to string
      decryptedRefreshToken = authInfo.getFields(true).refreshToken;
    });

    describe('getFields', () => {
      it('return value should not have a client secret or decrypted refresh token', () => {
        const fields = authInfo.getFields();
        const strObj = JSON.stringify(fields);
        // verify the returned object doesn't have secrets
        expect(() => walkAndSearchForSecrets(toJsonMap(fields) || {}, decryptedRefreshToken)).to.not.throw();

        expect(strObj).does.not.include(decryptedRefreshToken);
      });
    });

    describe('getOrgFrontDoorUrl', () => {
      it('return front door url', () => {
        const url = authInfo.getOrgFrontDoorUrl();
        const fields = authInfo.getFields(true);
        expect(url).include(fields.accessToken);
        expect(url).include(fields.instanceUrl);
        expect(url).include('/secur/frontdoor');
      });
    });

    describe('getConnectionOptions', () => {
      it('return value should not have a client secret or decrypted refresh token', () => {
        const fields = authInfo.getConnectionOptions();
        const strObj = JSON.stringify(fields);

        // verify the returned object doesn't have secrets
        expect(() => walkAndSearchForSecrets(toJsonMap(fields) || {}, decryptedRefreshToken)).to.not.throw();

        // double check the stringified objects don't have secrets.
        expect(strObj).does.not.include(decryptedRefreshToken);
      });

      it('should return app-specific connection options when app parameter is provided', () => {
        const clientApp = 'agent-jwt-app';
        const clientAppConfig = {
          accessToken: 'app-access-token',
          clientId: 'app-client-id',
          clientSecret: 'app-client-secret',
          refreshToken: 'app-refresh-token',
          oauthFlow: 'web' as const,
        };

        // Set up the apps field in auth info
        authInfo.update({
          clientApps: {
            [clientApp]: clientAppConfig,
          },
        });

        const fields = authInfo.getConnectionOptions(clientApp);

        // Verify app-specific connection options
        expect(fields.oauth2).to.have.property('clientId', 'app-client-id');
        expect(fields.oauth2).to.have.property('redirectUri');
        expect(fields.accessToken).to.equal('app-access-token');
        expect(fields).to.have.property('instanceUrl');
        expect(fields).to.have.property('refreshFn').and.is.a('function');
      });

      it('should throw error when app does not exist', () => {
        const clientApp = 'NonExistentApp';
        authInfo.update({
          clientApps: {
            SomeOtherApp: {
              accessToken: 'token',
              clientId: 'client',
              refreshToken: 'refresh',
              oauthFlow: 'web' as const,
            },
          },
        });
        expect(() => authInfo.getConnectionOptions(clientApp)).to.throw(
          `${authInfo.getUsername()} does not have a "${clientApp}" client app linked.`
        );
      });
    });

    describe('AuthInfo', () => {
      it('should not have a client secret or decrypted refresh token', () => {
        const authInfoString = JSON.stringify(authInfo);

        // verify the returned object doesn't have secrets
        expect(() => walkAndSearchForSecrets(toJsonMap(authInfo) || {}, decryptedRefreshToken)).to.not.throw();

        // double check the stringified objects don't have secrets.
        expect(authInfoString).does.not.include(decryptedRefreshToken);
      });
    });
  });

  describe('create', () => {
    const verifyAuthInfoRefreshToken = (
      authInfo: AuthInfo,
      authResponse: { access_token: string; instance_url: string },
      config?: { clientId?: string }
    ) => {
      // Verify the returned AuthInfo instance
      const authInfoConnOpts = authInfo.getConnectionOptions();
      expect(authInfoConnOpts).to.have.property('accessToken', authResponse.access_token);
      expect(authInfoConnOpts).to.have.property('instanceUrl', authResponse.instance_url);
      expect(authInfoConnOpts).to.not.have.property('refreshToken');
      expect(authInfoConnOpts['oauth2']).to.have.property('loginUrl', testOrg.instanceUrl);
      if (config?.clientId) {
        expect(authInfoConnOpts['oauth2']).to.have.property('clientId', config?.clientId);
      } else {
        expect(authInfoConnOpts['oauth2']).to.have.property('clientId', testOrg.defaultConnectedAppInfo.clientId);
      }

      expect(authInfoConnOpts['oauth2']).to.have.property('redirectUri', testOrg.redirectUri);
      expect(authInfo.getUsername()).to.equal(testOrg.username);
      expect(authInfo.isAccessTokenFlow(), 'authInfo.isAccessTokenFlow() should be false').to.be.false;
      expect(authInfo.isRefreshTokenFlow(), 'authInfo.isRefreshTokenFlow() should be true').to.be.true;
      expect(authInfo.isJwt(), 'authInfo.isJwt() should be false').to.be.false;
      expect(authInfo.isOauth(), 'authInfo.isOauth() should be true').to.be.true;
    };

    it('should return an AuthInfo instance when passed an access token as username', async () => {
      await $$.stubConfig({ [OrgConfigProperties.ORG_INSTANCE_URL]: testOrg.instanceUrl });

      const username =
        '00Dxx0000000001!AQEAQI3AIbublfW11ATFJl9T122vVPj5QaInBp6h9nPsUK8oW4rW5Os0ZjtsUU.DG9rXytUCh3RZvc_XYoRULiHeTMjyi6T1';
      const authInfo = await AuthInfo.create({ username });

      const expectedFields = {
        accessToken: username,
        instanceUrl: testOrg.instanceUrl,
        loginUrl: testOrg.instanceUrl,
      };
      expect(authInfo.getConnectionOptions()).to.deep.equal(expectedFields);
      expect(authInfo.isAccessTokenFlow(), 'authInfo.isAccessTokenFlow() should be true').to.be.true;
      expect(authInfo.isRefreshTokenFlow(), 'authInfo.isRefreshTokenFlow() should be false').to.be.false;
      expect(authInfo.isJwt(), 'authInfo.isJwt() should be false').to.be.false;
      expect(authInfo.isOauth(), 'authInfo.isOauth() should be false').to.be.false;
    });

    it('should return an AuthInfo instance when passed a parent username', async () => {
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

      await $$.stubConfig({ [OrgConfigProperties.ORG_INSTANCE_URL]: testOrg.instanceUrl });
      // Stub the http request (OAuth2.refreshToken())
      // This will be called for both, and we want to make sure the clientSecret is the
      // same for both.
      postParamsStub.callsFake((params) => {
        expect(params.client_secret).to.deep.equal(testOrg.clientSecret);
        return {
          access_token: testOrg.accessToken,
          instance_url: testOrg.instanceUrl,
          refresh_token: testOrg.refreshToken,
          id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
        };
      });

      const parentUsername = 'test@test.com_username_SaveTest1';
      await AuthInfo.create({
        username: parentUsername,
        oauth2Options: {
          clientId: testOrg.clientId,
          clientSecret: testOrg.clientSecret,
          loginUrl: testOrg.instanceUrl,
          authCode: testOrg.authcode,
        },
      });

      const authInfo = await AuthInfo.create({
        username: testOrg.username,
        parentUsername,
        oauth2Options: {
          loginUrl: testOrg.instanceUrl,
          authCode: testOrg.authcode,
        },
      });

      expect(postParamsStub.calledTwice).to.true;
      expect(authInfo.isAccessTokenFlow(), 'authInfo.isAccessTokenFlow() should be false').to.be.false;
      expect(authInfo.isRefreshTokenFlow(), 'authInfo.isRefreshTokenFlow() should be false').to.be.true;
      expect(authInfo.isJwt(), 'authInfo.isJwt() should be false').to.be.false;
      expect(authInfo.isOauth(), 'authInfo.isOauth() should be true').to.be.true;

      const expectedAuthConfig = {
        accessToken: testOrg.accessToken,
        instanceUrl: testOrg.instanceUrl,
        username: testOrg.username,
        orgId: '00DAuthInfoTest_orgId',
        loginUrl: testOrg.instanceUrl,
        refreshToken: testOrg.refreshToken,
        clientId: testOrg.clientId,
        clientSecret: testOrg.clientSecret,
        isDevHub: false,
      };
      expect(authInfoStubs.update.secondCall.args[0]).to.deep.equal(expectedAuthConfig);
    });

    it('should return an AuthInfo instance when passed an access token and instanceUrl for the access token flow', async () => {
      await $$.stubConfig({ [OrgConfigProperties.ORG_INSTANCE_URL]: testOrg.instanceUrl });

      stubUserRequest();

      const accessToken =
        '00Dxx0000000001!AQEAQI3AIbublfW11ATFJl9T122vVPj5QaInBp6h9nPsUK8oW4rW5Os0ZjtsUU.DG9rXytUCh3RZvc_XYoRULiHeTMjyi6T1';
      const authInfo = await AuthInfo.create({
        username: 'test',
        accessTokenOptions: {
          accessToken,
          instanceUrl: testOrg.instanceUrl,
          loginUrl: testOrg.instanceUrl,
        },
      });

      const expectedFields = {
        accessToken,
        instanceUrl: testOrg.instanceUrl,
        loginUrl: testOrg.instanceUrl,
      };
      expect(authInfo.getConnectionOptions()).to.deep.equal(expectedFields);
      expect(authInfo.isAccessTokenFlow(), 'authInfo.isAccessTokenFlow() should be true').to.be.true;
      expect(authInfo.isRefreshTokenFlow(), 'authInfo.isRefreshTokenFlow() should be false').to.be.false;
      expect(authInfo.isJwt(), 'authInfo.isJwt() should be false').to.be.false;
      expect(authInfo.isOauth(), 'authInfo.isOauth() should be false').to.be.false;
    });

    describe('access token options that already include identity', () => {
      const accessToken =
        '00Dxx0000000001!AQEAQI3AIbublfW11ATFJl9T122vVPj5QaInBp6h9nPsUK8oW4rW5Os0ZjtsUU.DG9rXytUCh3RZvc_XYoRULiHeTMjyi6T1';

      it('skips userinfo, dev hub, and org queries and stores the supplied fields', async () => {
        const userInfo = stubMethod($$.SANDBOX, AuthInfo.prototype, 'retrieveUserInfo').resolves();
        const devHub = stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(true);
        const orgShape = stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
        const authInfo = await AuthInfo.create({
          accessTokenOptions: {
            accessToken,
            instanceUrl: testOrg.instanceUrl,
            loginUrl: testOrg.loginUrl,
            username: 'user@example.com',
            orgId: '00D000000000001',
            userId: '005000000000001',
            namespacePrefix: '',
            isDevHub: false,
            isScratch: false,
            isSandbox: true,
            instanceName: 'USA123',
            name: 'Dreamhouse',
            orgEdition: 'Developer Edition',
            trailExpirationDate: '2026-12-01T00:00:00.000+0000',
            instanceApiVersion: '64.0',
            instanceApiVersionLastRetrieved: '9/29/2026, 3:00:00 PM',
          },
        });

        expect(userInfo.called).to.be.false;
        expect(devHub.called).to.be.false;
        expect(orgShape.called).to.be.false;
        expect(authInfo.getUsername()).to.equal('user@example.com');
        expect(authInfo.getFields()).to.include({
          username: 'user@example.com',
          orgId: '00D000000000001',
          userId: '005000000000001',
          namespacePrefix: '',
          isDevHub: false,
          isScratch: false,
          isSandbox: true,
          instanceName: 'USA123',
          name: 'Dreamhouse',
          orgEdition: 'Developer Edition',
          trailExpirationDate: '2026-12-01T00:00:00.000+0000',
          instanceApiVersion: '64.0',
          instanceApiVersionLastRetrieved: '9/29/2026, 3:00:00 PM',
        });
      });

      it('treats a null namespacePrefix as known and skips the org query', async () => {
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'retrieveUserInfo').resolves();
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(true);
        const orgShape = stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
        const authInfo = await AuthInfo.create({
          accessTokenOptions: {
            accessToken,
            instanceUrl: testOrg.instanceUrl,
            username: 'user@example.com',
            orgId: '00D000000000001',
            namespacePrefix: null,
            isDevHub: false,
          },
        });

        expect(orgShape.called).to.be.false;
        expect(authInfo.getFields().namespacePrefix).to.equal(null);
      });

      it('keeps the supplied username and stamps orgId from userinfo when orgId is absent', async () => {
        const userInfo = stubMethod($$.SANDBOX, AuthInfo.prototype, 'retrieveUserInfo').resolves({
          username: 'from-server@example.com',
          organizationId: '00D000000000002',
        });
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
        stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
        const authInfo = await AuthInfo.create({
          accessTokenOptions: {
            accessToken,
            instanceUrl: testOrg.instanceUrl,
            username: 'user@example.com',
          },
        });

        expect(userInfo.called).to.be.true;
        expect(authInfo.getUsername()).to.equal('user@example.com');
        expect(authInfo.getFields()).to.include({
          username: 'user@example.com',
          orgId: '00D000000000002',
        });
      });

      it('stamps username from userinfo when username is absent', async () => {
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'retrieveUserInfo').resolves({
          username: 'from-server@example.com',
          organizationId: '00D000000000003',
        });
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
        stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
        const authInfo = await AuthInfo.create({
          accessTokenOptions: {
            accessToken,
            instanceUrl: testOrg.instanceUrl,
            orgId: '00D000000000001',
          },
        });

        expect(authInfo.getUsername()).to.equal('from-server@example.com');
        expect(authInfo.getFields()).to.include({
          username: 'from-server@example.com',
          orgId: '00D000000000001',
        });
      });

      it('still queries dev hub and org shape when those fields are absent', async () => {
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'retrieveUserInfo').resolves();
        const devHub = stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
        const orgShape = stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
        await AuthInfo.create({
          accessTokenOptions: {
            accessToken,
            instanceUrl: testOrg.instanceUrl,
            username: 'user@example.com',
            orgId: '00D000000000001',
          },
        });

        expect(devHub.called).to.be.true;
        expect(orgShape.called).to.be.true;
      });

      it('still queries dev hub and org shape for jwt auth', async () => {
        authInfoStubs.authJwt.restore();
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'authJwt').resolves({
          instanceUrl: testOrg.instanceUrl,
          accessToken: testOrg.accessToken,
          username: testOrg.username,
        });
        const devHub = stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
        const orgShape = stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
        await AuthInfo.create({
          username: testOrg.username,
          oauth2Options: {
            clientId: testOrg.clientId,
            privateKey: testOrg.privateKey,
          },
        });

        expect(devHub.called).to.be.true;
        expect(orgShape.called).to.be.true;
      });
    });

    describe('JWT', () => {
      it('should return a JWT AuthInfo instance when passed a username and JWT auth options', async () => {
        $$.setConfigStubContents('AuthInfoConfig', { contents: await testOrg.getConfig() });
        const jwtConfig = {
          clientId: testOrg.clientId,
          loginUrl: testOrg.loginUrl,
          privateKey: testOrg.privateKey,
        };
        const jwtConfigClone = structuredClone(jwtConfig);
        const authResponse = {
          access_token: testOrg.accessToken,
          instance_url: testOrg.instanceUrl,
          id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
        };

        // Stub file I/O, http requests, and the DNS lookup
        const readJwtKey = stubMethod($$.SANDBOX, AuthInfo.prototype, 'readJwtKey').resolves(
          'authInfoTest_private_key'
        );
        postParamsStub.resolves(authResponse);
        stubMethod($$.SANDBOX, jwt, 'sign').resolves('authInfoTest_jwtToken');
        stubMethod($$.SANDBOX, dns, 'lookup').callsFake((url: string, done: (v: AnyJson, w: JsonMap) => {}) =>
          done(null, { address: '1.1.1.1', family: 4 })
        );

        // Create the JWT AuthInfo instance
        const authInfo = await AuthInfo.create({
          username: testOrg.username,
          oauth2Options: jwtConfig,
        });

        // Verify the returned AuthInfo instance
        const authInfoConnOpts = authInfo.getConnectionOptions();
        expect(authInfoConnOpts).to.have.property('accessToken', authResponse.access_token);
        expect(authInfoConnOpts).to.have.property('instanceUrl', authResponse.instance_url);
        expect(authInfoConnOpts).to.have.property('refreshFn').and.is.a('function');
        expect(authInfo.getUsername()).to.equal(testOrg.username);
        expect(authInfo.isAccessTokenFlow(), 'authInfo.isAccessTokenFlow() should be false').to.be.false;
        expect(authInfo.isRefreshTokenFlow(), 'authInfo.isRefreshTokenFlow() should be false').to.be.false;
        expect(authInfo.isJwt(), 'authInfo.isJwt() should be true').to.be.true;
        expect(authInfo.isOauth(), 'authInfo.isOauth() should be false').to.be.false;

        // Verify expected methods are called with expected args
        expect(authInfoStubs.initAuthOptions.called).to.be.true;
        expect(authInfoStubs.initAuthOptions.firstCall.args[0]).to.equal(jwtConfig);
        expect(authInfoStubs.update.called).to.be.true;
        expect(authInfoStubs.authJwt.called).to.be.true;
        expect(authInfoStubs.authJwt.firstCall.args[0]).to.include(jwtConfig);
        expect(
          orgAccessorReadSpy.callCount,
          'should have read an auth file once to ensure auth data did not already exist'
        ).to.equal(1);
        expect(readJwtKey.called).to.be.true;

        // Verify the jwtConfig object was not mutated by init() or authJwt()
        expect(jwtConfig).to.deep.equal(jwtConfigClone);

        const expectedAuthConfig = {
          accessToken: authResponse.access_token,
          clientId: testOrg.clientId,
          instanceUrl: testOrg.instanceUrl,
          orgId: authResponse.id.split('/')[0],
          loginUrl: jwtConfig.loginUrl,
          privateKey: jwtConfig.privateKey,
          isDevHub: false,
          // A new JWT login uses DPoP by default; the server returned a Bearer token type.
          tokenType: 'Bearer',
        };
        const { dpopKeyReference, ...authConfig } = authInfoStubs.update.firstCall.args[0] as AuthFields;
        expect(dpopKeyReference).to.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        expect(authConfig).to.deep.equal(expectedAuthConfig);
      });

      it('should return a JWT AuthInfo instance when passed a username from an auth file', async () => {
        const jwtData = await testOrg.getConfig();
        $$.setConfigStubContents('AuthInfoConfig', { contents: jwtData });

        // Create the JWT AuthInfo instance
        const authInfo = await AuthInfo.create({ username: testOrg.username });

        // Verify the returned AuthInfo instance
        const authInfoConnOpts = authInfo.getConnectionOptions();
        expect(authInfoConnOpts).to.have.property('accessToken', testOrg.accessToken);
        expect(authInfoConnOpts).to.have.property('instanceUrl', testOrg.instanceUrl);
        expect(authInfoConnOpts).to.have.property('refreshFn').and.is.a('function');
        expect(authInfo.getUsername()).to.equal(testOrg.username);
        expect(authInfo.isAccessTokenFlow(), 'authInfo.isAccessTokenFlow() should be false').to.be.false;
        expect(authInfo.isRefreshTokenFlow(), 'authInfo.isRefreshTokenFlow() should be false').to.be.false;
        expect(authInfo.isJwt(), 'authInfo.isJwt() should be true').to.be.true;
        expect(authInfo.isOauth(), 'authInfo.isOauth() should be false').to.be.false;

        // Verify authInfo.fields are encrypted
        expect(authInfo.getFields().accessToken).equals(jwtData.accessToken);
      });

      it('should throw an AuthInfoOverwriteError when both username and oauth data passed and auth file exists', async () => {
        $$.setConfigStubContents('AuthInfoConfig', { contents: await testOrg.getConfig() });
        stubMethod($$.SANDBOX, OrgAccessor.prototype, 'hasFile').resolves(true);

        try {
          await shouldThrow(
            AuthInfo.create({
              username: testOrg.username,
              oauth2Options: {
                clientId: testOrg.clientId,
                loginUrl: testOrg.loginUrl,
                privateKey: testOrg.privateKey,
              },
            })
          );
        } catch (err) {
          expect((err as Error).name).to.equal('AuthInfoOverwriteError');
        }
      });

      it('should throw a JWTAuthError when auth fails via a OAuth2.jwtAuthorize()', async () => {
        const jwtConfig = {
          clientId: testOrg.clientId,
          loginUrl: testOrg.loginUrl,
          privateKey: testOrg.privateKey,
        };

        // Stub file I/O, http requests, and the DNS lookup
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'readJwtKey').resolves('authInfoTest_private_key');
        postParamsStub.throws(new Error('authInfoTest_ERROR_MSG'));
        stubMethod($$.SANDBOX, jwt, 'sign').resolves('authInfoTest_jwtToken');
        stubMethod($$.SANDBOX, dns, 'lookup').callsFake((url: string, done: (v: AnyJson, w: JsonMap) => {}) =>
          done(null, { address: '1.1.1.1', family: 4 })
        );

        // Create the JWT AuthInfo instance
        try {
          await shouldThrow(AuthInfo.create({ username: testOrg.username, oauth2Options: jwtConfig }));
        } catch (err) {
          expect((err as Error).name).to.equal('JwtAuthError');
        }
      });

      it('should return a JWT AuthInfo instance when passed a username and JWT auth options despite failed DNS lookup', async () => {
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
        stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

        $$.setConfigStubContents('AuthInfoConfig', { contents: await testOrg.getConfig() });

        const jwtConfig = {
          clientId: testOrg.clientId,
          loginUrl: testOrg.loginUrl,
          privateKey: testOrg.privateKey,
        };
        const jwtConfigClone = structuredClone(jwtConfig);
        const authResponse = {
          access_token: testOrg.accessToken,
          instance_url: testOrg.instanceUrl,
          id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
        };

        // Stub file I/O, http requests, and the DNS lookup
        const readJwtKey = stubMethod($$.SANDBOX, AuthInfo.prototype, 'readJwtKey').resolves(
          'authInfoTest_private_key'
        );
        postParamsStub.resolves(authResponse);
        stubMethod($$.SANDBOX, jwt, 'sign').resolves('authInfoTest_jwtToken');
        stubMethod($$.SANDBOX, SfdcUrl.prototype, 'lookup').throws();

        // Create the JWT AuthInfo instance
        const authInfo = await AuthInfo.create({
          username: testOrg.username,
          oauth2Options: jwtConfig,
        });

        // Verify the returned AuthInfo instance
        const authInfoConnOpts = authInfo.getConnectionOptions();
        expect(authInfoConnOpts).to.have.property('accessToken', authResponse.access_token);
        expect(authInfoConnOpts).to.have.property('instanceUrl', testOrg.loginUrl);
        expect(authInfoConnOpts).to.have.property('refreshFn').and.is.a('function');
        expect(authInfo.getUsername()).to.equal(testOrg.username);
        expect(authInfo.isAccessTokenFlow(), 'authInfo.isAccessTokenFlow() should be false').to.be.false;
        expect(authInfo.isRefreshTokenFlow(), 'authInfo.isRefreshTokenFlow() should be false').to.be.false;
        expect(authInfo.isJwt(), 'authInfo.isJwt() should be true').to.be.true;
        expect(authInfo.isOauth(), 'authInfo.isOauth() should be false').to.be.false;

        // Verify expected methods are called with expected args
        expect(authInfoStubs.initAuthOptions.called).to.be.true;
        expect(authInfoStubs.initAuthOptions.firstCall.args[0]).to.equal(jwtConfig);
        expect(authInfoStubs.update.called).to.be.true;
        expect(authInfoStubs.authJwt.called).to.be.true;
        expect(authInfoStubs.authJwt.firstCall.args[0]).to.include(jwtConfig);
        expect(
          orgAccessorReadSpy.callCount,
          'should have read an auth file once to ensure auth data did not already exist'
        ).to.equal(1);
        expect(readJwtKey.called).to.be.true;

        // Verify the jwtConfig object was not mutated by init() or authJwt()
        expect(jwtConfig).to.deep.equal(jwtConfigClone);

        const expectedAuthConfig = {
          accessToken: authResponse.access_token,
          clientId: testOrg.clientId,
          instanceUrl: testOrg.loginUrl,
          orgId: authResponse.id.split('/')[0],
          loginUrl: jwtConfig.loginUrl,
          privateKey: jwtConfig.privateKey,
          isDevHub: false,
          // A new JWT login uses DPoP by default; the server returned a Bearer token type.
          tokenType: 'Bearer',
        };
        const { dpopKeyReference, ...authConfig } = authInfoStubs.update.firstCall.args[0] as AuthFields;
        expect(dpopKeyReference).to.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
        expect(authConfig).to.deep.equal(expectedAuthConfig);
      });
    });

    describe('Refresh Token', () => {
      it('should return a refresh token AuthInfo instance when passed a username and refresh token auth options', async () => {
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
        stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

        const refreshTokenConfig = {
          refreshToken: testOrg.refreshToken,
          loginUrl: testOrg.loginUrl,
        };
        const refreshTokenConfigClone = structuredClone(refreshTokenConfig);
        const authResponse = {
          access_token: testOrg.accessToken,
          instance_url: testOrg.instanceUrl,
          id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
        };

        // Stub the http request (OAuth2.refreshToken())
        postParamsStub.resolves(authResponse);

        // Create the refresh token AuthInfo instance
        const authInfo = await AuthInfo.create({
          username: testOrg.username,
          oauth2Options: refreshTokenConfig,
        });

        verifyAuthInfoRefreshToken(authInfo, authResponse);

        // Verify authInfo.fields are encrypted
        const crypto = await Crypto.create();
        // @ts-expect-error - undefined un-assignable to string
        expect(crypto.decrypt(authInfo.getFields().accessToken)).equals(authResponse.access_token);
        // @ts-expect-error - undefined un-assignable to string
        expect(crypto.decrypt(authInfo.getFields().refreshToken)).equals(refreshTokenConfig.refreshToken);

        // Verify expected methods are called with expected args
        expect(authInfoStubs.initAuthOptions.called).to.be.true;
        expect(authInfoStubs.initAuthOptions.firstCall.args[0]).to.equal(refreshTokenConfig);
        expect(authInfoStubs.update.called).to.be.true;
        expect(authInfoStubs.buildRefreshTokenConfig.called).to.be.true;
        expect(authInfoStubs.buildRefreshTokenConfig.firstCall.args[0]).to.include(refreshTokenConfig);

        // Verify the refreshTokenConfig object was not mutated by init() or buildRefreshTokenConfig()
        expect(refreshTokenConfig).to.deep.equal(refreshTokenConfigClone);

        const expectedAuthConfig = {
          accessToken: authResponse.access_token,
          instanceUrl: testOrg.instanceUrl,
          orgId: authResponse.id.split('/')[0],
          loginUrl: refreshTokenConfig.loginUrl,
          refreshToken: refreshTokenConfig.refreshToken,
          clientId: testOrg.defaultConnectedAppInfo.clientId,
          clientSecret: testOrg.defaultConnectedAppInfo.clientSecret,
          isDevHub: false,
          username: testOrg.username,
        };
        expect(authInfoStubs.update.firstCall.args[0]).to.deep.equal(expectedAuthConfig);
      });

      it('should return a refresh token AuthInfo instance with username in auth options', async () => {
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
        stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

        const refreshTokenConfig = {
          refreshToken: testOrg.refreshToken,
          loginUrl: testOrg.loginUrl,
          username: testOrg.username,
        };
        const refreshTokenConfigClone = structuredClone(refreshTokenConfig);
        const authResponse = {
          access_token: testOrg.accessToken,
          instance_url: testOrg.instanceUrl,
          id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
        };

        // Stub the http request (OAuth2.refreshToken())
        postParamsStub.resolves(authResponse);

        // Create the refresh token AuthInfo instance
        const authInfo = await AuthInfo.create({
          oauth2Options: refreshTokenConfig,
        });

        verifyAuthInfoRefreshToken(authInfo, authResponse);

        // Verify authInfo.fields are encrypted
        const crypto = await Crypto.create();
        // @ts-expect-error - undefined un-assignable to string
        expect(crypto.decrypt(authInfo.getFields().accessToken)).equals(authResponse.access_token);
        // @ts-expect-error - undefined un-assignable to string
        expect(crypto.decrypt(authInfo.getFields().refreshToken)).equals(refreshTokenConfig.refreshToken);

        // Verify expected methods are called with expected args
        expect(authInfoStubs.initAuthOptions.called).to.be.true;
        expect(authInfoStubs.initAuthOptions.firstCall.args[0]).to.equal(refreshTokenConfig);
        expect(authInfoStubs.update.called).to.be.true;
        expect(authInfoStubs.buildRefreshTokenConfig.called).to.be.true;
        expect(authInfoStubs.buildRefreshTokenConfig.firstCall.args[0]).to.include(refreshTokenConfig);

        // Verify the refreshTokenConfig object was not mutated by init() or buildRefreshTokenConfig()
        expect(refreshTokenConfig).to.deep.equal(refreshTokenConfigClone);

        const expectedAuthConfig = {
          accessToken: authResponse.access_token,
          instanceUrl: testOrg.instanceUrl,
          orgId: authResponse.id.split('/')[0],
          loginUrl: refreshTokenConfig.loginUrl,
          refreshToken: refreshTokenConfig.refreshToken,
          clientId: testOrg.defaultConnectedAppInfo.clientId,
          clientSecret: testOrg.defaultConnectedAppInfo.clientSecret,
          isDevHub: false,
          username: testOrg.username,
        };
        expect(authInfoStubs.update.firstCall.args[0]).to.deep.equal(expectedAuthConfig);
      });

      it('should return a refresh token AuthInfo instance without any username', async () => {
        const refreshTokenConfig = {
          refreshToken: testOrg.refreshToken,
          loginUrl: testOrg.loginUrl,
        };
        const refreshTokenConfigClone = structuredClone(refreshTokenConfig);
        const authResponse = {
          access_token: testOrg.accessToken,
          instance_url: testOrg.instanceUrl,
          id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
        };

        // Stub the http request (OAuth2.refreshToken())
        postParamsStub.resolves(authResponse);
        stubUserRequest();

        // Create the refresh token AuthInfo instance
        const authInfo = await AuthInfo.create({
          oauth2Options: refreshTokenConfig,
        });

        // Verify the returned AuthInfo instance
        const authInfoConnOpts = authInfo.getConnectionOptions();
        expect(authInfoConnOpts).to.have.property('accessToken', authResponse.access_token);
        expect(authInfoConnOpts).to.have.property('instanceUrl', authResponse.instance_url);
        expect(authInfoConnOpts).to.not.have.property('refreshToken');
        expect(authInfoConnOpts['oauth2']).to.have.property('loginUrl', testOrg.instanceUrl);
        expect(authInfoConnOpts['oauth2']).to.have.property('clientId', testOrg.defaultConnectedAppInfo.clientId);
        expect(authInfoConnOpts['oauth2']).to.have.property('redirectUri', testOrg.redirectUri);
        expect(authInfo.getUsername()).to.equal(testOrg.username.toUpperCase());
        expect(authInfo.isAccessTokenFlow(), 'authInfo.isAccessTokenFlow() should be false').to.be.false;
        expect(authInfo.isRefreshTokenFlow(), 'authInfo.isRefreshTokenFlow() should be true').to.be.true;
        expect(authInfo.isJwt(), 'authInfo.isJwt() should be false').to.be.false;
        expect(authInfo.isOauth(), 'authInfo.isOauth() should be true').to.be.true;

        // Verify authInfo.fields are encrypted
        const crypto = await Crypto.create();
        // @ts-expect-error - undefined un-assignable to string
        expect(crypto.decrypt(authInfo.getFields().accessToken)).equals(authResponse.access_token);
        // @ts-expect-error - undefined un-assignable to string
        expect(crypto.decrypt(authInfo.getFields().refreshToken)).equals(refreshTokenConfig.refreshToken);

        // Verify expected methods are called with expected args
        expect(authInfoStubs.initAuthOptions.called).to.be.true;
        expect(authInfoStubs.initAuthOptions.firstCall.args[0]).to.equal(refreshTokenConfig);
        expect(authInfoStubs.update.called).to.be.true;
        expect(authInfoStubs.buildRefreshTokenConfig.called).to.be.true;
        expect(authInfoStubs.buildRefreshTokenConfig.firstCall.args[0]).to.include(refreshTokenConfig);

        // Verify the refreshTokenConfig object was not mutated by init() or buildRefreshTokenConfig()
        expect(refreshTokenConfig).to.deep.equal(refreshTokenConfigClone);

        const expectedAuthConfig = {
          accessToken: authResponse.access_token,
          instanceUrl: testOrg.instanceUrl,
          orgId: authResponse.id.split('/')[0],
          loginUrl: refreshTokenConfig.loginUrl,
          refreshToken: refreshTokenConfig.refreshToken,
          clientId: testOrg.defaultConnectedAppInfo.clientId,
          clientSecret: testOrg.defaultConnectedAppInfo.clientSecret,
          isDevHub: false,
          username: testOrg.username.toUpperCase(),
        };
        expect(authInfoStubs.update.firstCall.args[0]).to.deep.equal(expectedAuthConfig);
      });

      it('should return a refresh token AuthInfo instance with custom clientId and clientSecret', async () => {
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
        stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

        const refreshTokenConfig = {
          clientId: 'authInfoTest_clientId',
          clientSecret: 'authInfoTest_clientSecret',
          refreshToken: testOrg.refreshToken,
          loginUrl: testOrg.loginUrl,
          redirectUri: 'http://localhost:1717/OauthRedirect',
        };
        const authResponse = {
          access_token: testOrg.accessToken,
          instance_url: testOrg.instanceUrl,
          id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
        };

        // Stub the http request (OAuth2.refreshToken())
        postParamsStub.resolves(authResponse);

        // Create the refresh token AuthInfo instance
        const authInfo = await AuthInfo.create({
          username: testOrg.username,
          oauth2Options: refreshTokenConfig,
        });

        verifyAuthInfoRefreshToken(authInfo, authResponse, refreshTokenConfig);

        // Verify authInfo.fields are encrypted
        const crypto = await Crypto.create();
        // @ts-expect-error - undefined un-assignable to string
        expect(crypto.decrypt(authInfo.getFields().accessToken)).equals(authResponse.access_token);
        // @ts-expect-error - undefined un-assignable to string
        expect(crypto.decrypt(authInfo.getFields().refreshToken)).equals(refreshTokenConfig.refreshToken);
        // @ts-expect-error - undefined un-assignable to string
        expect(crypto.decrypt(authInfo.getFields().clientSecret)).equals(refreshTokenConfig.clientSecret);

        // Verify expected methods are called with expected args
        expect(authInfoStubs.initAuthOptions.called).to.be.true;
        expect(authInfoStubs.initAuthOptions.firstCall.args[0]).to.equal(refreshTokenConfig);
        expect(authInfoStubs.update.called).to.be.true;
        expect(authInfoStubs.buildRefreshTokenConfig.called).to.be.true;
        expect(authInfoStubs.buildRefreshTokenConfig.firstCall.args[0]).to.include(refreshTokenConfig);

        const expectedAuthConfig = {
          accessToken: authResponse.access_token,
          instanceUrl: testOrg.instanceUrl,
          orgId: authResponse.id.split('/')[0],
          loginUrl: refreshTokenConfig.loginUrl,
          refreshToken: refreshTokenConfig.refreshToken,
          clientId: refreshTokenConfig.clientId,
          clientSecret: refreshTokenConfig.clientSecret,
          isDevHub: false,
          username: testOrg.username,
        };
        expect(authInfoStubs.update.firstCall.args[0]).to.deep.equal(expectedAuthConfig);
      });

      it('should throw a RefreshTokenAuthError when auth fails via a refresh token', async () => {
        const username = 'authInfoTest_username_RefreshToken_ERROR';
        const refreshTokenConfig = {
          clientId: 'authInfoTest_clientId',
          clientSecret: 'authInfoTest_clientSecret',
          refreshToken: testOrg.refreshToken,
          loginUrl: testOrg.loginUrl,
        };

        // Stub the http request (OAuth2.refreshToken())
        postParamsStub.throws(new Error('authInfoTest_ERROR_MSG'));

        // Create the refresh token AuthInfo instance
        try {
          await shouldThrow(AuthInfo.create({ username, oauth2Options: refreshTokenConfig }));
        } catch (err) {
          expect((err as Error).name).to.equal('RefreshTokenAuthError');
        }
      });
    });

    describe('Web Auth', () => {
      it('should return a refresh token AuthInfo instance when passed an authcode', async () => {
        const authCodeConfig = {
          authCode: testOrg.authcode,
          loginUrl: testOrg.loginUrl,
        };
        const authCodeConfigClone = structuredClone(authCodeConfig);
        const authResponse = {
          access_token: testOrg.accessToken,
          instance_url: testOrg.instanceUrl,
          id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
          refresh_token: testOrg.refreshToken,
        };

        // Stub the http requests (OAuth2.requestToken() and the request for the username)
        postParamsStub.resolves(authResponse);
        const stub = stubUserRequest();

        // Create the refresh token AuthInfo instance
        const authInfo = await AuthInfo.create({ oauth2Options: authCodeConfig });

        // Ensure we query for the username
        expect(stub.called).to.be.true;
        const authInfoConnOpts = authInfo.getConnectionOptions();
        expect(authInfoConnOpts).to.have.property('accessToken', authResponse.access_token);
        expect(authInfoConnOpts).to.have.property('instanceUrl', authResponse.instance_url);
        expect(authInfoConnOpts).to.not.have.property('refreshToken');
        expect(authInfoConnOpts['oauth2']).to.have.property('loginUrl', testOrg.instanceUrl); // why is this instanceUrl?
        expect(authInfoConnOpts['oauth2']).to.have.property('clientId', testOrg.defaultConnectedAppInfo.clientId);
        expect(authInfoConnOpts['oauth2']).to.have.property('redirectUri', testOrg.redirectUri);
        expect(authInfo.getUsername()).to.equal(testOrg.username.toUpperCase());
        expect(authInfo.isAccessTokenFlow(), 'authInfo.isAccessTokenFlow() should be false').to.be.false;
        expect(authInfo.isRefreshTokenFlow(), 'authInfo.isRefreshTokenFlow() should be true').to.be.true;
        expect(authInfo.isJwt(), 'authInfo.isJwt() should be false').to.be.false;
        expect(authInfo.isOauth(), 'authInfo.isOauth() should be true').to.be.true;

        // Verify authInfo.fields are encrypted
        const crypto = await Crypto.create();
        // @ts-expect-error - undefined un-assignable to string
        expect(crypto.decrypt(authInfo.getFields().accessToken)).equals(authResponse.access_token);
        // @ts-expect-error - undefined un-assignable to string
        expect(crypto.decrypt(authInfo.getFields().refreshToken)).equals(authResponse.refresh_token);

        // Verify expected methods are called with expected args
        expect(authInfoStubs.initAuthOptions.called).to.be.true;
        expect(authInfoStubs.initAuthOptions.firstCall.args[0]).to.equal(authCodeConfig);
        expect(authInfoStubs.update.called).to.be.true;
        expect(authInfoStubs.exchangeToken.called).to.be.true;
        expect(authInfoStubs.exchangeToken.firstCall.args[0]).to.include(authCodeConfig);

        // Verify the authCodeConfig object was not mutated by init() or buildWebAuthConfig()
        expect(authCodeConfig).to.deep.equal(authCodeConfigClone);

        const expectedAuthConfig = {
          accessToken: authResponse.access_token,
          instanceUrl: testOrg.instanceUrl,
          username: testOrg.username.toUpperCase(),
          orgId: authResponse.id.split('/')[0],
          loginUrl: authCodeConfig.loginUrl,
          refreshToken: authResponse.refresh_token,
          isDevHub: false,
          // These need to be passed in by the consumer. Since they are not, they will show up as undefined.
          // In a non-test environment, the exchange will fail because no clientId is supplied.
          clientId: undefined,
          clientSecret: undefined,
        };
        expect(authInfoStubs.update.firstCall.args[0]).to.deep.equal(expectedAuthConfig);
      });

      it('should return access token and refresh token when using authCode; verifier should be the same.', async () => {
        /**
         * The way web oauth works is first you must request a one-time auth code. Typically
         * you send a hashed number to the server; the number is called the code verifier and the hashed value the code_challenge
         * After the code is returned you then request an access token by passing along the returned code
         * an you also include the UNHASHED code verifier value. If these two items match from when the authcode was issued the
         * access/refresh tokens are then returned.
         *
         * Typically the authCode is obtained by authenticating to salesforce via a generated url that contains the
         * connected app info plus this code challenge. After successful authentication the browser is sent a redirect url
         * that includes the authCode.
         *
         * This test just makes sure the auth code exchange method is using the same codeVerifier. By creating the
         * codeVerifier instance you can first generate the url then pass it to AuthInfo. Then everything lines up.
         */
        const options: JwtOAuth2Config & { authCode?: string } = {
          clientId: testOrg.clientId,
          clientSecret: testOrg.clientSecret,
          loginUrl: testOrg.loginUrl,
          redirectUri: testOrg.redirectUri,
        };
        const oauth2 = new OAuth2(options);
        options.authCode = '123456';

        const authResponse = {
          access_token: testOrg.accessToken,
          instance_url: testOrg.instanceUrl,
          id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
          refresh_token: testOrg.refreshToken,
        };
        // Stub the http requests (OAuth2.requestToken() and the request for the username)
        postParamsStub.resolves(authResponse);
        stubUserRequest();

        await AuthInfo.create({ oauth2Options: options, oauth2 });
        expect(authInfoStubs.exchangeToken.args.length).to.equal(1);
        expect(authInfoStubs.exchangeToken.args[0].length).to.equal(2);
        expect(authInfoStubs.exchangeToken.args[0][1]).to.have.property('codeVerifier', oauth2.codeVerifier);
      });

      it('should throw a AuthCodeExchangeError when auth fails via an auth code', async () => {
        const authCodeConfig = {
          authCode: testOrg.authcode,
          loginUrl: testOrg.loginUrl,
        };

        // Stub the http request (OAuth2.requestToken())
        postParamsStub.throws(new Error('authInfoTest_ERROR_MSG'));

        // Create the auth code AuthInfo instance
        try {
          await shouldThrow(AuthInfo.create({ oauth2Options: authCodeConfig }));
        } catch (err) {
          expect((err as Error).name).to.equal('AuthCodeExchangeError');
        }
      });

      it('should throw a AuthCodeUsernameRetrievalError when userInfo retrieval fails after auth code exchange', async () => {
        const authCodeConfig = {
          authCode: testOrg.authcode,
          loginUrl: testOrg.loginUrl,
        };
        const authResponse = {
          access_token: testOrg.accessToken,
          instance_url: testOrg.instanceUrl,
          id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
          refresh_token: testOrg.refreshToken,
        };

        // Stub the http request (OAuth2.requestToken())
        postParamsStub.resolves(authResponse);
        stubUserRequest({
          statusCode: 404,
          body: [
            {
              message: 'Could not retrieve the username after successful auth code exchange.\nDue to: %s',
              errorCode: 'AuthCodeUsernameRetrievalError',
            },
          ],
        });

        // Create the auth code AuthInfo instance
        try {
          await shouldThrow(AuthInfo.create({ oauth2Options: authCodeConfig }));
        } catch (err) {
          expect((err as Error).name).to.equal('AuthCodeUsernameRetrievalError');
        }
      });

      it('should throw a AuthCodeUsernameRetrievalError when user sobject retrieval fails after auth code exchange', async () => {
        const authCodeConfig = {
          authCode: testOrg.authcode,
          loginUrl: testOrg.loginUrl,
        };
        const authResponse = {
          access_token: testOrg.accessToken,
          instance_url: testOrg.instanceUrl,
          id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
          refresh_token: testOrg.refreshToken,
        };

        // Stub the http request (OAuth2.requestToken())
        postParamsStub.resolves(authResponse);

        stubUserRequest(
          { body: { preferred_username: testOrg.username, organization_id: testOrg.orgId }, statusCode: 200 },
          {
            statusCode: 404,
            body: [
              {
                message: 'Could not retrieve the username after successful auth code exchange.\nDue to: %s',
                errorCode: 'AuthCodeUsernameRetrievalError',
              },
            ],
          }
        );

        // Create the auth code AuthInfo instance
        try {
          await shouldThrow(AuthInfo.create({ oauth2Options: authCodeConfig }));
        } catch (err) {
          expect((err as Error).name).to.equal('AuthCodeUsernameRetrievalError');
        }
      });

      it('should throw an error when neither username nor options have been passed', async () => {
        try {
          await shouldThrow(AuthInfo.create());
        } catch (err) {
          expect((err as Error).name).to.equal('AuthInfoCreationError');
        }
      });
    });
  });

  describe('save', () => {
    it('should update the AuthInfo fields, and write to file', async () => {
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

      const refreshTokenConfig = {
        refreshToken: testOrg.refreshToken,
        loginUrl: testOrg.loginUrl,
      };
      const authResponse = {
        access_token: testOrg.accessToken,
        instance_url: testOrg.instanceUrl,
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
        expirationDate: testOrg.expirationDate,
      };

      // Stub the http request (OAuth2.refreshToken())
      postParamsStub.resolves(authResponse);

      // Create the AuthInfo instance
      const authInfo = await AuthInfo.create({
        username: testOrg.username,
        oauth2Options: refreshTokenConfig,
      });

      expect(authInfo.getUsername()).to.equal(testOrg.username);

      // reset the AuthInfo.update stub so we only look at what happens with AuthInfo.save().
      authInfoStubs.update.resetHistory();

      // Save new fields
      const changedData = { accessToken: testOrg.accessToken, expirationDate: testOrg.expirationDate };
      await authInfo.save(changedData);

      expect(authInfoStubs.update.called).to.be.true;
      expect(authInfoStubs.update.firstCall.args[0]).to.deep.equal(changedData);
      // expect(configFileWrite.called).to.be.true;

      const crypto = await Crypto.create();
      // eslint-disable-next-line @typescript-eslint/no-unsafe-call
      const decryptedActualFields = $$.stubs.configWrite.lastCall.thisValue.toObject() as AuthFields & {
        timestamp: string;
      };
      // @ts-expect-error - undefined un-assignable to string
      decryptedActualFields.accessToken = crypto.decrypt(decryptedActualFields.accessToken);
      // @ts-expect-error - undefined un-assignable to string
      decryptedActualFields.refreshToken = crypto.decrypt(decryptedActualFields.refreshToken);
      // @ts-expect-error - undefined un-assignable to string
      decryptedActualFields.clientSecret = crypto.decrypt(decryptedActualFields.clientSecret);
      // @ts-expect-error - operand must be optional
      delete decryptedActualFields.timestamp;
      const expectedFields = {
        accessToken: changedData.accessToken,
        instanceUrl: testOrg.instanceUrl,
        username: testOrg.username,
        orgId: authResponse.id.split('/')[0],
        loginUrl: refreshTokenConfig.loginUrl,
        refreshToken: refreshTokenConfig.refreshToken,
        isDevHub: false,
        // clientId and clientSecret are now stored in the file, even the defaults.
        // We just hard code the legacy values here to ensure old auth files will still work.
        clientId: 'PlatformCLI',
        clientSecret: undefined,
        expirationDate: testOrg.expirationDate,
      };
      // Note that this also verifies the clientId and clientSecret are not persisted,
      // and that data is encrypted when saved (because we have to decrypt it to verify here).
      expect(decryptedActualFields).to.deep.equal(expectedFields);
    });

    it('should strip invalid instanceApiVersion on update', async () => {
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

      const refreshTokenConfig = {
        refreshToken: testOrg.refreshToken,
        loginUrl: testOrg.loginUrl,
      };
      const authResponse = {
        access_token: testOrg.accessToken,
        instance_url: testOrg.instanceUrl,
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
        expirationDate: testOrg.expirationDate,
      };

      postParamsStub.resolves(authResponse);

      const authInfo = await AuthInfo.create({
        username: testOrg.username,
        oauth2Options: refreshTokenConfig,
      });

      authInfoStubs.update.resetHistory();

      // Calling update with invalid instanceApiVersion should not persist it
      authInfo.update({ instanceApiVersion: 'latest' });
      const fields = authInfo.getFields();
      expect(fields.instanceApiVersion).to.be.undefined;
    });

    it('should allow valid instanceApiVersion on update', async () => {
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

      const refreshTokenConfig = {
        refreshToken: testOrg.refreshToken,
        loginUrl: testOrg.loginUrl,
      };
      const authResponse = {
        access_token: testOrg.accessToken,
        instance_url: testOrg.instanceUrl,
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
        expirationDate: testOrg.expirationDate,
      };

      postParamsStub.resolves(authResponse);

      const authInfo = await AuthInfo.create({
        username: testOrg.username,
        oauth2Options: refreshTokenConfig,
      });

      authInfoStubs.update.resetHistory();

      // Calling update with valid instanceApiVersion should persist it
      authInfo.update({ instanceApiVersion: '61.0' });
      const fields = authInfo.getFields();
      expect(fields.instanceApiVersion).to.equal('61.0');
    });

    it('should not save accesstoken files', async () => {
      // invalid access token
      const username =
        '00DB0000000H3bm!AQcAQFpuHljRg_fn_n.0g_3GJTXeCI_sQEucmwq2o5yd3.mwof3ODbsfWrJ4MCro8DOjpaloqoRFzAJ8w8f.TrjRiSaFSpvo';

      // Create the AuthInfo instance
      const authInfo = await AuthInfo.create({
        username,
        accessTokenOptions: {
          accessToken: username,
          instanceUrl: testOrg.instanceUrl,
        },
      });

      expect(authInfo.getUsername()).to.equal(username);

      $$.stubs.configWrite.rejects(new Error('Should not call save'));
      await authInfo.save();
      // If the test doesn't blow up, it is a success because the write (reject) never happened
    });
  });

  describe('refreshFn', () => {
    it('should call init() and save()', async () => {
      const refreshedToken = '123456789abc';

      const context = {
        getUsername: () => '',
        getFields: $$.SANDBOX.stub()
          .onFirstCall()
          .callsFake((decrypt = false) => ({
            loginUrl: testOrg.loginUrl,
            clientId: testOrg.clientId,
            privateKey: 'authInfoTest/jwt/server.key',
            accessToken: decrypt ? testOrg.accessToken : testOrg.encryptedAccessToken,
          }))
          .onSecondCall()
          .callsFake((decrypt = false) => ({
            loginUrl: testOrg.loginUrl,
            clientId: testOrg.clientId,
            privateKey: 'authInfoTest/jwt/server.key',
            accessToken: decrypt ? refreshedToken : testOrg.encryptedAccessToken,
          })),
        initAuthOptions: $$.SANDBOX.stub(),
        save: $$.SANDBOX.stub(),
        logger: $$.TEST_LOGGER,
      };
      const testCallback = $$.SANDBOX.stub();
      testCallback.resolves();

      context.initAuthOptions.resolves();
      context.save.resolves();
      // @ts-expect-error - null not valid
      await AuthInfo.prototype['refreshFn'].call(context, null, testCallback);

      expect(context.initAuthOptions.called, 'Should have called AuthInfo.initAuthOptions() during refreshFn()').to.be
        .true;
      const expectedInitArgs = {
        loginUrl: testOrg.loginUrl,
        clientId: testOrg.clientId,
        privateKey: testOrg.privateKey,
        accessToken: testOrg.accessToken,
      };
      expect(context.initAuthOptions.firstCall.args[0]).to.deep.equal(expectedInitArgs);
      expect(context.save.called, 'Should have called AuthInfo.save() during refreshFn()').to.be.true;
      expect(testCallback.called, 'Should have called the callback passed to refreshFn()').to.be.true;
      expect(
        testCallback.firstCall.args[1],
        'Should have passed the new access token to the refreshFn callback'
      ).to.equal(refreshedToken);
    });

    it('should path.resolve jwtkeyfilepath', async () => {
      const resolveSpy = $$.SANDBOX.spy(pathImport, 'resolve');

      authInfoStubs.authJwt.restore();
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'authJwt').resolves({
        instanceUrl: '',
        accessToken: '',
      });
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

      await AuthInfo.create({
        username: testOrg.username,
        oauth2Options: {
          clientId: testOrg.clientId,
          privateKeyFile: testOrg.privateKey,
        },
      });
      expect(resolveSpy.lastCall.args[0]).to.equal(testOrg.privateKey);
    });

    it('should call the callback with OrgDataNotAvailableError when AuthInfo.init() fails', async () => {
      const context = {
        getUsername: () => '',
        getFields: () => ({
          loginUrl: testOrg.loginUrl,
          clientId: testOrg.clientId,
          privateKey: testOrg.privateKey,
          accessToken: testOrg.encryptedAccessToken,
        }),
        initAuthOptions: $$.SANDBOX.stub(),
        save: $$.SANDBOX.stub(),
        logger: $$.TEST_LOGGER,
      };
      const testCallback = $$.SANDBOX.spy();
      context.initAuthOptions.throws(new Error('Error: Data Not Available'));
      context.save.resolves();
      // @ts-expect-error: null connection
      await AuthInfo.prototype['refreshFn'].call(context, null, testCallback);
      expect(testCallback.called).to.be.true;

      const sfError = testCallback.firstCall.args[0];
      expect(sfError.name).to.equal('OrgDataNotAvailableError', sfError.message as string);
    });

    it('persists the rotated refresh token returned by the server (RTR)', async () => {
      // Refresh Token Rotation: when a token-refresh response returns a NEW refresh_token,
      // AuthInfo must persist it, replacing the token it sent. Today buildRefreshTokenConfig()
      // re-saves the token it was given instead of the one the server returned, so this fails.
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

      const originalRefreshToken = testOrg.refreshToken;
      const rotatedRefreshToken = `${testOrg.refreshToken}_ROTATED`;

      // Initial auth: the server echoes back the original refresh token.
      postParamsStub.resolves({
        access_token: testOrg.accessToken,
        instance_url: testOrg.instanceUrl,
        refresh_token: originalRefreshToken,
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
      });

      const authInfo = await AuthInfo.create({
        username: testOrg.username,
        oauth2Options: {
          refreshToken: originalRefreshToken,
          loginUrl: testOrg.loginUrl,
        },
      });

      // Sanity check: the original refresh token is stored after the initial auth.
      expect(authInfo.getFields(true).refreshToken).to.equal(originalRefreshToken);

      // A token refresh occurs and the server rotates the refresh token (RTR enabled on the app).
      postParamsStub.resolves({
        access_token: `${testOrg.accessToken}_REFRESHED`,
        instance_url: testOrg.instanceUrl,
        refresh_token: rotatedRefreshToken,
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
      });

      // Drive the real refresh path: refreshFn -> initAuthOptions -> buildRefreshTokenConfig -> save.
      const refreshFn = authInfo.getConnectionOptions().refreshFn as (
        conn: unknown,
        callback: (err: Error | null, accessToken?: string) => Promise<void>
      ) => Promise<void>;

      let refreshedAccessToken: string | undefined;
      await refreshFn(null, async (err, accessToken) => {
        if (err) {
          throw err;
        }
        refreshedAccessToken = accessToken;
      });

      // The refreshed access token propagated back to jsforce's session-refresh callback.
      expect(refreshedAccessToken).to.equal(`${testOrg.accessToken}_REFRESHED`);

      // RTR: the rotated refresh token must now be persisted, replacing the original.
      expect(authInfo.getFields(true).refreshToken).to.equal(rotatedRefreshToken);
    });

    it('routes refresh through the refresh-token flow (not JWT) when a stale privateKey lingers, and stores the rotated token', async () => {
      // Guard test. An auth file that carries BOTH a stale privateKey (from a prior JWT auth) and a
      // refreshToken (from a later web auth) can already exist on disk (e.g. created before the
      // exchangeToken cleanup below). initAuthOptions checks options.privateKey first, so without the
      // guard `!options.refreshToken` this refresh would misroute into the JWT branch and never store
      // the rotated refresh token. Seed the corrupt file directly so this asserts the guard in
      // isolation, independent of how the file became corrupt.
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

      const corruptFields = {
        ...(await testOrg.getConfig()), // has privateKey
        refreshToken: testOrg.refreshToken,
      };
      expect(corruptFields.privateKey, 'precondition: seeded file has a stale privateKey').to.be.a('string');
      expect(corruptFields.refreshToken, 'precondition: seeded file also has a refreshToken').to.be.a('string');
      $$.setConfigStubContents('AuthInfoConfig', { contents: corruptFields });

      const authInfo = await AuthInfo.create({ username: testOrg.username });

      // Sanity: the loaded file has both fields and is treated as a refresh-token flow.
      expect(authInfo.getFields(true).privateKey).to.be.a('string');
      expect(authInfo.getFields(true).refreshToken).to.equal(testOrg.refreshToken);
      expect(authInfo.isRefreshTokenFlow(), 'a file with a refreshToken is a refresh-token flow').to.be.true;

      // A refresh occurs and the server rotates the refresh token.
      const rotatedRefreshToken = `${testOrg.refreshToken}_ROTATED`;
      postParamsStub.resolves({
        access_token: `${testOrg.accessToken}_REFRESHED`,
        instance_url: testOrg.instanceUrl,
        refresh_token: rotatedRefreshToken,
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
      });

      // Only observe the branch taken during the refresh, not the initial create.
      authInfoStubs.authJwt.resetHistory();
      authInfoStubs.buildRefreshTokenConfig.resetHistory();

      const refreshFn = authInfo.getConnectionOptions().refreshFn as (
        conn: unknown,
        callback: (err: Error | null, accessToken?: string) => Promise<void>
      ) => Promise<void>;

      let refreshedAccessToken: string | undefined;
      await refreshFn(null, async (err, accessToken) => {
        if (err) {
          throw err;
        }
        refreshedAccessToken = accessToken;
      });

      // The refresh took the refresh-token branch, not the JWT branch.
      expect(authInfoStubs.buildRefreshTokenConfig.called, 'refresh should use buildRefreshTokenConfig').to.be.true;
      expect(authInfoStubs.authJwt.called, 'refresh should NOT use authJwt despite the stale privateKey').to.be.false;

      // The refreshed access token propagated back, and the rotated refresh token was persisted.
      expect(refreshedAccessToken).to.equal(`${testOrg.accessToken}_REFRESHED`);
      expect(authInfo.getFields(true).refreshToken).to.equal(rotatedRefreshToken);
    });

    it('clears a stale privateKey from the auth file when re-authenticating via web (auth code)', async () => {
      // exchangeToken cleanup. A user JWT-auths (auth file has a privateKey), then runs `sf org login
      // web` for the same org. Web login discovers the username only AFTER the code exchange, so
      // AuthInfo.create is called with NO username and the overwrite guard (init()) is skipped; the
      // save path merges (Object.assign) the web fields over the existing file. exchangeToken returns
      // privateKey: undefined so the merge cannot retain the stale JWT-only field.
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

      // Existing JWT auth file for this org (has privateKey, no refreshToken).
      const jwtFields = await testOrg.getConfig();
      expect(jwtFields.privateKey, 'precondition: seeded JWT auth file has a privateKey').to.be.a('string');
      expect(jwtFields.refreshToken, 'precondition: seeded JWT auth file has no refreshToken').to.be.undefined;
      $$.setConfigStubContents('AuthInfoConfig', { contents: jwtFields });

      // Re-authenticate the SAME org via the web/auth-code flow (no username, as `sf org login web` does).
      postParamsStub.resolves({
        access_token: testOrg.accessToken,
        instance_url: testOrg.instanceUrl,
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
        refresh_token: testOrg.refreshToken,
      });
      // Discover the SAME username (same case) so the web auth merges onto the seeded JWT file.
      stubUserRequest(
        { statusCode: 200, body: { preferred_username: testOrg.username, organization_id: testOrg.orgId } },
        { statusCode: 200, body: { Username: testOrg.username } }
      );

      const authInfo = await AuthInfo.create({
        oauth2Options: { authCode: testOrg.authcode, loginUrl: testOrg.loginUrl },
      });

      // The web auth took effect and the stale JWT privateKey was cleared, not merged forward.
      expect(authInfo.getFields(true).refreshToken, 'web auth should have stored a refresh token').to.equal(
        testOrg.refreshToken
      );
      expect(authInfo.isRefreshTokenFlow(), 'should be a refresh-token flow after web auth').to.be.true;
      expect(authInfo.getFields().privateKey, 'stale privateKey should be cleared after switching to web auth').to.be
        .undefined;
    });

    // Shared setup for the RTR concurrency tests: create a refresh-token AuthInfo holding the original
    // token, then hand back the driver bits (refreshFn + a helper to run it and capture the access token).
    const createRefreshTokenAuthInfo = async (): Promise<{
      authInfo: AuthInfo;
      originalRefreshToken: string;
      drive: () => Promise<string | undefined>;
    }> => {
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

      const originalRefreshToken = ensureString(testOrg.refreshToken);
      postParamsStub.resolves({
        access_token: testOrg.accessToken,
        instance_url: testOrg.instanceUrl,
        refresh_token: originalRefreshToken,
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
      });

      const authInfo = await AuthInfo.create({
        username: testOrg.username,
        oauth2Options: { refreshToken: originalRefreshToken, loginUrl: testOrg.loginUrl },
      });
      expect(authInfo.getFields(true).refreshToken).to.equal(originalRefreshToken);

      // Any token-endpoint POST after this point would mean we (re-)refreshed rather than adopted.
      postParamsStub.resetHistory();

      const refreshFn = authInfo.getConnectionOptions().refreshFn as (
        conn: unknown,
        callback: (err: Error | null, accessToken?: string) => Promise<void>
      ) => Promise<void>;
      const drive = async (): Promise<string | undefined> => {
        let refreshedAccessToken: string | undefined;
        await refreshFn(null, async (err, accessToken) => {
          if (err) {
            throw err;
          }
          refreshedAccessToken = accessToken;
        });
        return refreshedAccessToken;
      };

      return { authInfo, originalRefreshToken, drive };
    };

    it('adopts an already-rotated token WITHOUT taking the lock (fast path)', async () => {
      // A late arrival: by the time we look, disk already holds a rotated token. We must adopt it
      // lock-free so late contenders never queue on the lock.
      const { authInfo, originalRefreshToken, drive } = await createRefreshTokenAuthInfo();

      const adoptedRefreshToken = `${originalRefreshToken}_ROTATED_BY_OTHER`;
      const adoptedAccessToken = `${testOrg.accessToken}_ROTATED_BY_OTHER`;
      const peekStub = stubMethod($$.SANDBOX, OrgAccessor.prototype, 'peek').resolves({
        refreshToken: adoptedRefreshToken,
        accessToken: adoptedAccessToken,
      });
      const lockInitStub = stubMethod($$.SANDBOX, fileLocking, 'lockInit');

      const refreshedAccessToken = await drive();

      expect(peekStub.called, 'should consult on-disk tokens').to.be.true;
      expect(lockInitStub.called, 'fast-path adoption must not take the lock').to.be.false;
      expect(postParamsStub.called, 'an already-rotated token must be adopted, not re-refreshed').to.be.false;
      expect(refreshedAccessToken).to.equal(adoptedAccessToken);
      expect(authInfo.getFields(true).refreshToken).to.equal(adoptedRefreshToken);
    });

    it('takes the lock, re-checks under it, and adopts a token that rotated while it waited (double-checked)', async () => {
      // Disk still shows our token on the pre-lock peek, so we take the lock. While we waited, the holder
      // rotated and released; the under-lock re-peek sees the new token and we adopt instead of rotating.
      const { authInfo, originalRefreshToken, drive } = await createRefreshTokenAuthInfo();

      const adoptedRefreshToken = `${originalRefreshToken}_ROTATED_BY_OTHER`;
      const adoptedAccessToken = `${testOrg.accessToken}_ROTATED_BY_OTHER`;
      const peekStub = stubMethod($$.SANDBOX, OrgAccessor.prototype, 'peek');
      peekStub.onFirstCall().resolves({ refreshToken: originalRefreshToken }); // pre-lock: not yet rotated
      peekStub.resolves({ refreshToken: adoptedRefreshToken, accessToken: adoptedAccessToken }); // under lock: rotated

      const unlockSpy = $$.SANDBOX.stub().resolves();
      const lockInitStub = stubMethod($$.SANDBOX, fileLocking, 'lockInit').resolves({
        writeAndUnlock: $$.SANDBOX.stub().resolves(),
        unlock: unlockSpy,
      });

      const refreshedAccessToken = await drive();

      expect(lockInitStub.calledOnce, 'should acquire the token-rotation lock').to.be.true;
      expect(lockInitStub.firstCall.args[0] as string).to.match(/\.token-rotation$/);
      expect(unlockSpy.calledOnce, 'the lock should be released').to.be.true;
      expect(peekStub.callCount, 'should peek before and again under the lock').to.be.greaterThanOrEqual(2);
      expect(postParamsStub.called, 'a token rotated under the lock must be adopted, not re-refreshed').to.be.false;
      expect(refreshedAccessToken).to.equal(adoptedAccessToken);
      expect(authInfo.getFields(true).refreshToken).to.equal(adoptedRefreshToken);
    });

    it('retries the lock (does not refresh unlocked) and adopts once the holder rotates (ELOCKED)', async () => {
      // A straggler under heavy concurrency exhausts the lock's acquisition retries (ELOCKED). It must NOT
      // fall back to an unlocked refresh (that would race the holder and double-rotate under RTR); it loops,
      // re-reads disk at the top of the next pass, sees the holder's now-persisted token, and adopts it.
      const { authInfo, originalRefreshToken, drive } = await createRefreshTokenAuthInfo();

      const adoptedRefreshToken = `${originalRefreshToken}_ROTATED_BY_OTHER`;
      const adoptedAccessToken = `${testOrg.accessToken}_ROTATED_BY_OTHER`;
      const peekStub = stubMethod($$.SANDBOX, OrgAccessor.prototype, 'peek');
      peekStub.onFirstCall().resolves({ refreshToken: originalRefreshToken }); // pass 1: not yet rotated
      peekStub.resolves({ refreshToken: adoptedRefreshToken, accessToken: adoptedAccessToken }); // pass 2: rotated

      const lockInitStub = stubMethod($$.SANDBOX, fileLocking, 'lockInit').rejects(
        Object.assign(new Error('Lock file is already being held'), { code: 'ELOCKED' })
      );

      const refreshedAccessToken = await drive();

      expect(lockInitStub.calledOnce, 'should have attempted (and failed) to acquire the lock once').to.be.true;
      expect(peekStub.callCount, 'should re-read on-disk tokens on the next pass').to.be.greaterThanOrEqual(2);
      expect(postParamsStub.called, 'a contended straggler must adopt, not re-refresh unlocked').to.be.false;
      expect(refreshedAccessToken).to.equal(adoptedAccessToken);
      expect(authInfo.getFields(true).refreshToken).to.equal(adoptedRefreshToken);
    });

    it('retries a contended lock, then acquires it and performs the real refresh when no one else rotated (ELOCKED)', async () => {
      // ELOCKED does not mean someone rotated: the holder may have crashed (stale lock later steal-able) or
      // been slow. Here the on-disk token never changes, so after a failed attempt we re-acquire the lock and
      // perform the rotation ourselves rather than adopting or giving up.
      const { authInfo, originalRefreshToken, drive } = await createRefreshTokenAuthInfo();

      // Disk always shows our own (un-rotated) token: nobody else ever rotated.
      stubMethod($$.SANDBOX, OrgAccessor.prototype, 'peek').resolves({
        refreshToken: originalRefreshToken,
      });

      const unlockSpy = $$.SANDBOX.stub().resolves();
      const lockInitStub = stubMethod($$.SANDBOX, fileLocking, 'lockInit');
      lockInitStub
        .onFirstCall()
        .rejects(Object.assign(new Error('Lock file is already being held'), { code: 'ELOCKED' }));
      lockInitStub.resolves({ writeAndUnlock: $$.SANDBOX.stub().resolves(), unlock: unlockSpy }); // acquired on retry
      const saveSpy = $$.SANDBOX.spy(authInfo, 'save');

      const refreshedAccessToken = await drive();

      expect(lockInitStub.callCount, 'should retry the lock after ELOCKED and then acquire it').to.equal(2);
      expect(unlockSpy.calledOnce, 'the acquired lock should be released').to.be.true;
      expect(postParamsStub.called, 'holding the lock with no rotation on disk must perform the real refresh').to.be
        .true;
      // The refresh must be written back to disk under the lock (before unlock), so contenders behind us adopt it.
      expect(saveSpy.called, 'the real refresh must persist the rotated token via save()').to.be.true;
      expect(saveSpy.calledBefore(unlockSpy), 'save() must run before the lock is released').to.be.true;
      // The refresh persists the (re-issued) token; we did not adopt anyone else's.
      expect(refreshedAccessToken).to.equal(testOrg.accessToken);
      expect(authInfo.getFields(true).refreshToken).to.equal(originalRefreshToken);
    });

    it('falls through to a locked refresh when the auth file cannot be read (peek returns null)', async () => {
      // peek() returns null for a missing/unreadable auth file. There is nothing to adopt, so we must not
      // skip the lock: we take it, re-check under it (still null), and perform a normal refresh under the
      // lock. This exercises the `onDisk?.refreshToken` null-guard as a real runtime fallback.
      const { authInfo, originalRefreshToken, drive } = await createRefreshTokenAuthInfo();

      const peekStub = stubMethod($$.SANDBOX, OrgAccessor.prototype, 'peek').resolves(null);
      const unlockSpy = $$.SANDBOX.stub().resolves();
      const lockInitStub = stubMethod($$.SANDBOX, fileLocking, 'lockInit').resolves({
        writeAndUnlock: $$.SANDBOX.stub().resolves(),
        unlock: unlockSpy,
      });
      const saveSpy = $$.SANDBOX.spy(authInfo, 'save');

      const refreshedAccessToken = await drive();

      expect(peekStub.called, 'should still consult disk').to.be.true;
      expect(lockInitStub.calledOnce, 'a null peek must not skip the lock; it takes it and refreshes').to.be.true;
      expect(unlockSpy.calledOnce, 'the lock should be released').to.be.true;
      expect(postParamsStub.called, 'with nothing to adopt we perform the real refresh under the lock').to.be.true;
      expect(saveSpy.called, 'the refreshed token must be persisted').to.be.true;
      expect(refreshedAccessToken).to.equal(testOrg.accessToken);
      expect(authInfo.getFields(true).refreshToken).to.equal(originalRefreshToken);
    });

    it('persists the rotated token before enrichment runs, so a post-rotation failure cannot strand it (window closure)', async () => {
      // The rotation POST invalidates the old refresh token server-side the instant it returns. If any
      // enrichment step that follows in initAuthOptions (determineIfDevHub, orgs.read, update/encrypt,
      // determineOrg) throws, the rotated token would be stranded in memory while the old one is already
      // dead: auth permanently broken until re-login. We save the rotated token immediately after the POST,
      // before enrichment, so a later throw still leaves the live token on disk. Here orgs.read throws right
      // after a successful rotation, standing in for any post-POST enrichment failure.
      const { authInfo, originalRefreshToken, drive } = await createRefreshTokenAuthInfo();

      const rotatedRefreshToken = `${originalRefreshToken}_ROTATED`;
      postParamsStub.resolves({
        access_token: `${testOrg.accessToken}_NEW`,
        instance_url: testOrg.instanceUrl,
        refresh_token: rotatedRefreshToken,
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
      });

      // Disk shows our own (un-rotated) token, so we take the lock and perform the real refresh (not adopt).
      stubMethod($$.SANDBOX, OrgAccessor.prototype, 'peek').resolves({ refreshToken: originalRefreshToken });
      const unlockSpy = $$.SANDBOX.stub().resolves();
      stubMethod($$.SANDBOX, fileLocking, 'lockInit').resolves({
        writeAndUnlock: $$.SANDBOX.stub().resolves(),
        unlock: unlockSpy,
      });

      // orgs.read runs AFTER the rotation POST and the early save in initAuthOptions; make it throw. It is
      // spied globally in beforeEach, so restore before re-stubbing it to reject.
      orgAccessorReadSpy.restore();
      const readStub = stubMethod($$.SANDBOX, OrgAccessor.prototype, 'read').rejects(
        new Error('disk read blew up after the rotation POST')
      );
      const saveSpy = $$.SANDBOX.spy(authInfo, 'save');

      let error: Error | undefined;
      try {
        await drive();
      } catch (err) {
        error = err as Error;
      }

      expect(error?.message, 'the post-rotation enrichment failure must propagate').to.include(
        'disk read blew up after the rotation POST'
      );
      expect(postParamsStub.called, 'the real rotation POST should have fired').to.be.true;
      expect(readStub.called, 'enrichment (orgs.read) should have run and thrown').to.be.true;
      expect(saveSpy.called, 'the rotated token must be persisted before enrichment can fail').to.be.true;
      expect(
        authInfo.getFields(true).refreshToken,
        'the live rotated token must be persisted, not the invalidated one'
      ).to.equal(rotatedRefreshToken);
      expect(unlockSpy.calledOnce, 'the lock must be released even when enrichment throws').to.be.true;
    });

    it('throws an actionable timeout when a holder keeps the lock for the entire budget (genuinely stuck)', async () => {
      // A process holds (and keeps refreshing) the rotation lock forever without persisting a new token, so
      // every acquisition attempt ELOCKEDs and disk never changes. We must give up with an actionable error
      // rather than refreshing unlocked. Fake Date so each attempt burns the wait budget without real time.
      const { drive } = await createRefreshTokenAuthInfo();

      const clock = $$.SANDBOX.useFakeTimers({ toFake: ['Date'] });
      // Disk never shows a rotation.
      stubMethod($$.SANDBOX, OrgAccessor.prototype, 'peek').resolves({ refreshToken: undefined });
      const lockInitStub = stubMethod($$.SANDBOX, fileLocking, 'lockInit').callsFake(async () => {
        // Model one real lockInit acquisition cycle (~10s of retries) burning down the 35s budget.
        clock.tick(11_000);
        throw Object.assign(new Error('Lock file is already being held'), { code: 'ELOCKED' });
      });

      let caught: Error | undefined;
      try {
        await drive();
      } catch (err) {
        caught = err as Error;
      }

      expect(caught, 'a genuinely stuck holder must produce a timeout error').to.be.instanceOf(Error);
      expect(caught?.message, 'timeout message should be actionable').to.match(/Timed out waiting/);
      // within(2,5) encodes the budget ratio: 11s ticks against the 35s deadline (~10s inner cycle) give
      // ~3-4 attempts. This intentionally couples to Duration.seconds(35) in the method — if that budget
      // changes materially, this bound trips and forces a look, rather than silently under/over-retrying.
      expect(lockInitStub.callCount, 'should retry until the budget elapses, not loop forever').to.be.within(2, 5);
      expect(postParamsStub.called, 'a genuinely stuck holder must not trigger an unlocked refresh').to.be.false;
    });

    it('takes the token-rotation lock for a both-fields file (stale privateKey + refreshToken)', async () => {
      // Gate coverage for the collapsed `fields.refreshToken` gate (was `refreshToken && !privateKey`). A
      // file carrying BOTH a stale privateKey (prior JWT) and a real refreshToken (later web auth) must
      // STILL take the rotation lock; the lingering privateKey must not route it around the single-flight
      // path (which would reopen the RTR double-rotate window). Seed the corrupt file directly.
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

      const corruptFields = {
        ...(await testOrg.getConfig()), // has privateKey
        refreshToken: testOrg.refreshToken,
      };
      expect(corruptFields.privateKey, 'precondition: seeded file has a stale privateKey').to.be.a('string');
      expect(corruptFields.refreshToken, 'precondition: seeded file also has a refreshToken').to.be.a('string');
      $$.setConfigStubContents('AuthInfoConfig', { contents: corruptFields });

      const authInfo = await AuthInfo.create({ username: testOrg.username });
      expect(authInfo.getFields(true).privateKey, 'precondition: loaded file still has both fields').to.be.a('string');

      postParamsStub.resolves({
        access_token: `${testOrg.accessToken}_REFRESHED`,
        instance_url: testOrg.instanceUrl,
        refresh_token: `${testOrg.refreshToken}_ROTATED`,
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
      });

      // peek returns our own (un-rotated) token so the loop acquires the lock and rotates (not adopts).
      stubMethod($$.SANDBOX, OrgAccessor.prototype, 'peek').resolves({ refreshToken: testOrg.refreshToken });
      const unlockSpy = $$.SANDBOX.stub().resolves();
      const lockInitStub = stubMethod($$.SANDBOX, fileLocking, 'lockInit').resolves({
        writeAndUnlock: $$.SANDBOX.stub().resolves(),
        unlock: unlockSpy,
      });

      const refreshFn = authInfo.getConnectionOptions().refreshFn as (
        conn: unknown,
        callback: (err: Error | null, accessToken?: string) => Promise<void>
      ) => Promise<void>;
      await refreshFn(null, async (err) => {
        if (err) {
          throw err;
        }
      });

      expect(lockInitStub.calledOnce, 'a both-fields file must still take the token-rotation lock').to.be.true;
      expect(lockInitStub.firstCall.args[0] as string).to.match(/\.token-rotation$/);
      expect(unlockSpy.calledOnce, 'the lock should be released').to.be.true;
    });

    it('does not take the token-rotation lock for the JWT flow (no rotating refresh token)', async () => {
      // JWT mints a fresh access token from a signed assertion and carries no refresh token, so concurrent
      // JWT refreshes are independent and safe. The lock (and the on-disk re-read) must be skipped for JWT.
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
      $$.setConfigStubContents('AuthInfoConfig', { contents: await testOrg.getConfig() });

      // Stub JWT file I/O + signing so authJwt can complete without touching the filesystem/network shape.
      // These must be in place before AuthInfo.create, which performs the initial JWT auth.
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'readJwtKey').resolves('authInfoTest_private_key');
      stubMethod($$.SANDBOX, jwt, 'sign').resolves('authInfoTest_jwtToken');
      stubMethod($$.SANDBOX, SfdcUrl.prototype, 'lookup').throws();
      postParamsStub.resolves({
        access_token: `${testOrg.accessToken}_REFRESHED`,
        instance_url: testOrg.instanceUrl,
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
      });

      const authInfo = await AuthInfo.create({
        username: testOrg.username,
        oauth2Options: {
          clientId: testOrg.clientId,
          loginUrl: testOrg.loginUrl,
          privateKey: testOrg.privateKey,
        },
      });
      expect(authInfo.isJwt(), 'precondition: should be a JWT auth').to.be.true;

      authInfoStubs.authJwt.resetHistory();

      const lockInitStub = stubMethod($$.SANDBOX, fileLocking, 'lockInit').resolves({
        writeAndUnlock: $$.SANDBOX.stub().resolves(),
        unlock: $$.SANDBOX.stub().resolves(),
      });
      const peekStub = stubMethod($$.SANDBOX, OrgAccessor.prototype, 'peek');

      const refreshFn = authInfo.getConnectionOptions().refreshFn as (
        conn: unknown,
        callback: (err: Error | null, accessToken?: string) => Promise<void>
      ) => Promise<void>;

      await refreshFn(null, async (err) => {
        if (err) {
          throw err;
        }
      });

      expect(authInfoStubs.authJwt.called, 'JWT refresh should mint via authJwt').to.be.true;
      expect(lockInitStub.called, 'JWT refresh must not take the token-rotation lock').to.be.false;
      expect(peekStub.called, 'JWT refresh should not re-read on-disk tokens').to.be.false;
    });
  });

  describe('getAuthorizationUrl', () => {
    let scope: string;
    beforeEach(() => {
      scope = env.getString('SFDX_AUTH_SCOPES', '');
    });
    afterEach(() => {
      env.setString('SFDX_AUTH_SCOPES', scope);
    });

    it('should return the correct url', () => {
      const options = {
        clientId: testOrg.clientId,
        redirectUri: testOrg.redirectUri,
        loginUrl: testOrg.loginUrl,
      };
      const url = AuthInfo.getAuthorizationUrl(options);

      expect(url.startsWith(options.loginUrl), 'authorization URL should start with the loginUrl').to.be.true;
      expect(url).to.contain('state=');
      expect(url).to.contain('prompt=login');
      expect(url).to.contain('scope=refresh_token%20api%20web');
    });

    it('should return the correct url with modified scope', () => {
      const options = {
        clientId: testOrg.clientId,
        redirectUri: testOrg.redirectUri,
        loginUrl: testOrg.loginUrl,
        scope: 'test',
      };
      const url = AuthInfo.getAuthorizationUrl(options);

      expect(url.startsWith(options.loginUrl), 'authorization URL should start with the loginUrl').to.be.true;
      expect(url).to.contain('state=');
      expect(url).to.contain('prompt=login');
      expect(url).to.contain('scope=test');
    });

    it('should return the correct url with env scope', () => {
      env.setString('SFDX_AUTH_SCOPES', 'from-env');
      const options = {
        clientId: testOrg.clientId,
        redirectUri: testOrg.redirectUri,
        loginUrl: testOrg.loginUrl,
      };
      const url = AuthInfo.getAuthorizationUrl(options);

      expect(url.startsWith(options.loginUrl), 'authorization URL should start with the loginUrl').to.be.true;
      expect(url).to.contain('state=');
      expect(url).to.contain('prompt=login');
      expect(url).to.contain('scope=from-env');
    });

    it('should return the correct url with option over env', () => {
      env.setString('SFDX_AUTH_SCOPES', 'from-env');
      const options = {
        clientId: testOrg.clientId,
        redirectUri: testOrg.redirectUri,
        loginUrl: testOrg.loginUrl,
        scope: 'from-option',
      };
      const url = AuthInfo.getAuthorizationUrl(options);

      expect(url.startsWith(options.loginUrl), 'authorization URL should start with the loginUrl').to.be.true;
      expect(url).to.contain('state=');
      expect(url).to.contain('prompt=login');
      expect(url).to.contain('scope=from-option');
    });

    it('should return the correct url with state', () => {
      const state = JSON.stringify({ PORT: 12_345, CODE_BUILDER_STATE: '1234567890' });
      const options = {
        clientId: 'CodeBuilder',
        redirectUri: testOrg.redirectUri,
        loginUrl: testOrg.loginUrl,
        state,
        scope: 'test',
      };
      const url = AuthInfo.getAuthorizationUrl(options);

      expect(url.startsWith(options.loginUrl), 'authorization URL should start with the loginUrl').to.be.true;
      expect(url).to.contain(`state=${encodeURIComponent(state)}`);
      expect(url).to.contain('prompt=login');
      expect(url).to.contain('scope=test');
      expect(url).to.contain('client_id=CodeBuilder');
    });
  });

  describe('getSfdxAuthUrl', () => {
    it('should return the correct sfdx auth url', async () => {
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

      const authResponse = {
        access_token: testOrg.accessToken,
        instance_url: testOrg.instanceUrl,
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
      };

      // Stub the http request (OAuth2.refreshToken())
      postParamsStub.resolves(authResponse);

      // Create the refresh token AuthInfo instance
      const authInfo = await AuthInfo.create({
        username: testOrg.username,
        oauth2Options: {
          refreshToken: testOrg.refreshToken,
          loginUrl: testOrg.loginUrl,
        },
      });

      expect(authInfo.getSfdxAuthUrl()).to.contain(
        `force://PlatformCLI::${testOrg.refreshToken}@${testOrg.instanceUrl.replace('https://', '')}`
      );
    });

    it('should handle instance url with a port on it', async () => {
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

      const url = new URL(`${testOrg.instanceUrl}:6101`);

      const authResponse = {
        access_token: testOrg.accessToken,
        instance_url: url.toString(),
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
      };

      // Stub the http request (OAuth2.refreshToken())
      postParamsStub.resolves(authResponse);

      // Create the refresh token AuthInfo instance
      const authInfo = await AuthInfo.create({
        username: testOrg.username,
        oauth2Options: {
          refreshToken: testOrg.refreshToken,
          loginUrl: url.toString(),
        },
      });

      // host will include the port
      const result = authInfo.getSfdxAuthUrl();
      expect(result).to.contain(url.port);
      expect(result).to.contain(url.host);
    });

    it('should handle undefined client secret', async () => {
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

      const authResponse = {
        access_token: testOrg.accessToken,
        instance_url: testOrg.instanceUrl,
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
      };

      // Stub the http request (OAuth2.refreshToken())
      postParamsStub.resolves(authResponse);

      // Create the refresh token AuthInfo instance
      const authInfo = await AuthInfo.create({
        username: testOrg.username,
        oauth2Options: {
          refreshToken: testOrg.refreshToken,
          loginUrl: testOrg.loginUrl,
        },
      });

      // delete the client secret
      authInfo.update({ clientSecret: undefined });
      const instanceUrl = testOrg.instanceUrl.replace('https://', '');
      expect(authInfo.getSfdxAuthUrl()).to.contain(`force://PlatformCLI::${testOrg.refreshToken}@${instanceUrl}`);
    });

    describe('error conditions', () => {
      it('should handle undefined refresh token', async () => {
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
        stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

        const authResponse = {
          access_token: testOrg.accessToken,
          instance_url: testOrg.instanceUrl,
          id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
        };

        // Stub the http request (OAuth2.refreshToken())
        postParamsStub.resolves(authResponse);

        // Create the refresh token AuthInfo instance
        const authInfo = await AuthInfo.create({
          username: testOrg.username,
          oauth2Options: {
            refreshToken: testOrg.refreshToken,
            loginUrl: testOrg.loginUrl,
          },
        });

        // delete the refresh token
        authInfo.update({ ...authInfo.getFields(), refreshToken: undefined });
        expect(() => authInfo.getSfdxAuthUrl()).to.throw('undefined refreshToken');
      });

      it('should handle undefined instance url', async () => {
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
        stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

        const authResponse = {
          access_token: testOrg.accessToken,
          instance_url: testOrg.instanceUrl,
          id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
        };

        // Stub the http request (OAuth2.refreshToken())
        postParamsStub.resolves(authResponse);

        // Create the refresh token AuthInfo instance
        const authInfo = await AuthInfo.create({
          username: testOrg.username,
          oauth2Options: {
            refreshToken: testOrg.refreshToken,
            loginUrl: testOrg.loginUrl,
          },
        });

        // delete the instance url
        authInfo.update({ ...authInfo.getFields(), instanceUrl: undefined });

        expect(() => authInfo.getSfdxAuthUrl()).to.throw('undefined instanceUrl');
      });
    });
  });

  describe('setAlias', () => {
    const alias = 'MyAlias';

    it('should set alias', async () => {
      const aliasAccessorSpy = spyMethod($$.SANDBOX, AliasAccessor.prototype, 'setAndSave');
      const authInfo = await AuthInfo.create({ username: testOrg.username });
      await authInfo.setAlias(alias);
      expect(aliasAccessorSpy.callCount).to.equal(1);
      expect(aliasAccessorSpy.firstCall.args).to.deep.equal([alias, testOrg.username]);
    });
  });

  describe('setAsDefault', () => {
    const alias = 'MyAlias';
    let configSpy: sinon.SinonSpy;

    beforeEach(() => {
      configSpy = spyMethod($$.SANDBOX, Config.prototype, 'set');
    });

    it('should set username to target-org', async () => {
      stubMethod($$.SANDBOX, AliasAccessor.prototype, 'get').returns(null);
      const authInfo = await AuthInfo.create({ username: testOrg.username });
      await authInfo.setAsDefault({ org: true });
      expect(configSpy.called).to.be.true;
      expect(configSpy.firstCall.args).to.deep.equal([OrgConfigProperties.TARGET_ORG, testOrg.username]);
    });

    it('should set username to target-dev-hub', async () => {
      stubMethod($$.SANDBOX, AliasAccessor.prototype, 'get').returns(null);
      const authInfo = await AuthInfo.create({ username: testOrg.username });
      await authInfo.setAsDefault({ devHub: true });
      expect(configSpy.called).to.be.true;
      expect(configSpy.firstCall.args).to.deep.equal([OrgConfigProperties.TARGET_DEV_HUB, testOrg.username]);
    });

    it('should set alias to target-org', async () => {
      stubMethod($$.SANDBOX, AliasAccessor.prototype, 'get').returns(alias);
      const authInfo = await AuthInfo.create({ username: testOrg.username });
      await authInfo.setAsDefault({ org: true });
      expect(configSpy.called).to.be.true;
      expect(configSpy.firstCall.args).to.deep.equal([OrgConfigProperties.TARGET_ORG, alias]);
    });

    it('should set alias to target-dev-hub', async () => {
      stubMethod($$.SANDBOX, AliasAccessor.prototype, 'get').returns(alias);
      const authInfo = await AuthInfo.create({ username: testOrg.username });
      await authInfo.setAsDefault({ devHub: true });
      expect(configSpy.called).to.be.true;
      expect(configSpy.firstCall.args).to.deep.equal([OrgConfigProperties.TARGET_DEV_HUB, alias]);
    });

    it('should use global config if local config fails', async () => {
      stubMethod($$.SANDBOX, AliasAccessor.prototype, 'get').returns(null);
      stubMethod($$.SANDBOX, Config, 'create')
        .withArgs({ isGlobal: false })
        .throws()
        .withArgs({ isGlobal: true })
        .callThrough();
      const authInfo = await AuthInfo.create({ username: testOrg.username });
      await authInfo.setAsDefault({ org: true });
      expect(configSpy.called).to.be.true;
      expect(configSpy.firstCall.args).to.deep.equal([OrgConfigProperties.TARGET_ORG, testOrg.username]);
    });
  });

  describe('getDefaultInstanceUrl', () => {
    it('should return the configured instance url if it exists', async () => {
      await $$.stubConfig({ [OrgConfigProperties.ORG_INSTANCE_URL]: testOrg.instanceUrl });
      expect(AuthInfo.getDefaultInstanceUrl()).to.equal(testOrg.instanceUrl);
    });

    it('should return the default instance url if no configured instance url exists', () => {
      expect(AuthInfo.getDefaultInstanceUrl()).to.equal('https://login.salesforce.com');
    });
  });

  describe('hasAuthentications', () => {
    it('should return false', async () => {
      stubMethod($$.SANDBOX, OrgAccessor.prototype, 'list').returns([]);
      expect(await AuthInfo.hasAuthentications()).to.be.false;
    });

    it('should return true', async () => {
      await $$.stubAuths(testOrg);
      expect(await AuthInfo.hasAuthentications()).to.be.true;
    });
  });
  describe('listAllAuthorizations', () => {
    describe('with no AuthInfo.create errors', () => {
      beforeEach(async () => {
        await $$.stubAuths(testOrg);
      });

      it('should return list of authorizations with web oauthMethod', async () => {
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'isJwt').returns(false);
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'isOauth').returns(true);
        const auths = await AuthInfo.listAllAuthorizations(
          (orgAuth) => orgAuth.oauthMethod !== 'jwt' && !orgAuth.isScratchOrg
        );
        expect(auths).to.deep.equal([
          {
            aliases: [],
            configs: [],
            isScratchOrg: false,
            username: testOrg.username,
            orgId: testOrg.orgId,
            instanceUrl: testOrg.instanceUrl,
            accessToken: testOrg.accessToken,
            oauthMethod: 'web',
            isDevHub: false,
            isExpired: 'unknown',
            isSandbox: false,
          },
        ]);
      });

      it('should return list of authorizations with jwt oauthMethod', async () => {
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'isJwt').returns(true);
        const auths = await AuthInfo.listAllAuthorizations();
        expect(auths).to.deep.equal([
          {
            aliases: [],
            configs: [],
            isScratchOrg: false,
            username: testOrg.username,
            orgId: testOrg.orgId,
            instanceUrl: testOrg.instanceUrl,
            accessToken: testOrg.accessToken,
            oauthMethod: 'jwt',
            isDevHub: false,
            isExpired: 'unknown',
            isSandbox: false,
          },
        ]);
      });

      it('should return list of authorizations with token oauthMethod', async () => {
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'isJwt').returns(false);
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'isOauth').returns(false);
        const auths = await AuthInfo.listAllAuthorizations();
        expect(auths).to.deep.equal([
          {
            aliases: [],
            configs: [],
            isScratchOrg: false,
            username: testOrg.username,
            orgId: testOrg.orgId,
            instanceUrl: testOrg.instanceUrl,
            accessToken: testOrg.accessToken,
            oauthMethod: 'token',
            isDevHub: false,
            isExpired: 'unknown',
            isSandbox: false,
          },
        ]);
      });

      it('should return list of authorizations with aliases', async () => {
        $$.stubAliases({ MyAlias: testOrg.username });
        const auths = await AuthInfo.listAllAuthorizations(
          (orgAuth) => orgAuth.aliases?.length === 1 && orgAuth.aliases.includes('MyAlias')
        );
        expect(auths).to.deep.equal([
          {
            aliases: ['MyAlias'],
            configs: [],
            isScratchOrg: false,
            username: testOrg.username,
            orgId: testOrg.orgId,
            instanceUrl: testOrg.instanceUrl,
            accessToken: testOrg.accessToken,
            oauthMethod: 'jwt',
            isDevHub: false,
            isExpired: 'unknown',
            isSandbox: false,
          },
        ]);
      });

      it('should return list of authorizations with configs', async () => {
        $$.stubAliases({ MyAlias: testOrg.username });
        await $$.stubConfig({
          [OrgConfigProperties.TARGET_ORG]: 'MyAlias',
          [OrgConfigProperties.TARGET_DEV_HUB]: testOrg.username,
        });
        const auths = await AuthInfo.listAllAuthorizations((orgAuth) =>
          orgAuth.configs ? orgAuth.configs.includes(OrgConfigProperties.TARGET_ORG) : false
        );
        expect(auths).to.deep.equal([
          {
            aliases: ['MyAlias'],
            configs: [OrgConfigProperties.TARGET_DEV_HUB, OrgConfigProperties.TARGET_ORG],
            isScratchOrg: false,
            username: testOrg.username,
            orgId: testOrg.orgId,
            instanceUrl: testOrg.instanceUrl,
            accessToken: testOrg.accessToken,
            oauthMethod: 'jwt',
            isDevHub: false,
            isExpired: 'unknown',
            isSandbox: false,
          },
        ]);
      });

      it('should return list of authorizations devhub username', async () => {
        const expiryDate = new Date(Date.now());
        expiryDate.setFullYear(expiryDate.getFullYear() + 1);
        stubMethod($$.SANDBOX, AuthInfo.prototype, 'getFields').returns({
          ...(await testOrg.getConfig()),
          devHubUsername: 'foobarusername',
          expirationDate: expiryDate.toISOString(),
        });
        const auths = await AuthInfo.listAllAuthorizations();
        expect(auths).to.deep.equal([
          {
            aliases: [],
            configs: [],
            isScratchOrg: true,
            username: testOrg.username,
            orgId: testOrg.orgId,
            instanceUrl: testOrg.instanceUrl,
            accessToken: testOrg.accessToken,
            oauthMethod: 'jwt',
            isDevHub: false,
            isExpired: false,
            isSandbox: false,
          },
        ]);
      });
    });

    describe('with AuthInfo.create errors', () => {
      beforeEach(async () => {
        await $$.stubAuths(testOrg);
        stubMethod($$.SANDBOX, AuthInfo, 'create').withArgs({ username: testOrg.username }).throws(new Error('FAIL!'));
      });

      it('should return list of authorizations with unknown oauthMethod', async () => {
        const auths = await AuthInfo.listAllAuthorizations((orgAuth) => orgAuth.error === 'FAIL!');
        expect(auths).to.deep.equal([
          {
            aliases: [],
            configs: [],
            username: testOrg.username,
            orgId: testOrg.orgId,
            instanceUrl: testOrg.instanceUrl,
            isExpired: 'unknown',
            accessToken: undefined,
            oauthMethod: 'unknown',
            error: 'FAIL!',
          },
        ]);
      });

      it('should return list of authorizations with unknown oauthMethod and alias', async () => {
        $$.stubAliases({ MyAlias: testOrg.username });
        const auths = await AuthInfo.listAllAuthorizations();
        expect(auths).to.deep.equal([
          {
            aliases: ['MyAlias'],
            configs: [],
            username: testOrg.username,
            orgId: testOrg.orgId,
            instanceUrl: testOrg.instanceUrl,
            isExpired: 'unknown',
            accessToken: undefined,
            oauthMethod: 'unknown',
            error: 'FAIL!',
          },
        ]);
      });
    });
  });

  describe('parseSfdxAuthUrl', () => {
    it('should parse the correct url with no client secret', () => {
      const options = AuthInfo.parseSfdxAuthUrl(
        'force://PlatformCLI::5Aep861_OKMvio5gy8xCNsXxybPdupY9fVEZyeVOvb4kpOZx5Z1QLB7k7n5flEqEWKcwUQEX1I.O5DCFwjlYUB.@test.my.salesforce.com'
      );

      expect(options.refreshToken).to.equal(
        '5Aep861_OKMvio5gy8xCNsXxybPdupY9fVEZyeVOvb4kpOZx5Z1QLB7k7n5flEqEWKcwUQEX1I.O5DCFwjlYUB.'
      );
      expect(options.clientId).to.equal('PlatformCLI');
      expect(options.clientSecret).to.equal('');
      expect(options.loginUrl).to.equal('https://test.my.salesforce.com');
    });

    it('should parse the correct url with a port on the end', () => {
      const options = AuthInfo.parseSfdxAuthUrl(
        'force://PlatformCLI::5Aep861_OKMvio5gy8xCNsXxybPdupY9fVEZyeVOvb4kpOZx5Z1QLB7k7n5flEqEWKcwUQEX1I.O5DCFwjlYUB.@test.my.salesforce.com:6101'
      );

      expect(options.refreshToken).to.equal(
        '5Aep861_OKMvio5gy8xCNsXxybPdupY9fVEZyeVOvb4kpOZx5Z1QLB7k7n5flEqEWKcwUQEX1I.O5DCFwjlYUB.'
      );
      expect(options.clientId).to.equal('PlatformCLI');
      expect(options.clientSecret).to.equal('');
      expect(options.loginUrl).to.equal('https://test.my.salesforce.com:6101');
    });

    it('should parse an id, secret, and token that include = for padding', () => {
      const options = AuthInfo.parseSfdxAuthUrl(
        'force://3MVG9SemV5D80oBfPBCgboxuJ9cOMLWNM1DDOZ8zgvJGsz13H3J66coUBCFF3N0zEgLYijlkqeWk4ot_Q2.4o=:438437816653243682==:5Aep861_OKMvio5gy8xCNsXxybPdupY9fVEZyeVOvb4kpOZx5Z1QLB7k7n5flEqEWKcwUQEX1I.O5DCFwjlYU==@test.my.salesforce.com'
      );

      expect(options.refreshToken).to.equal(
        '5Aep861_OKMvio5gy8xCNsXxybPdupY9fVEZyeVOvb4kpOZx5Z1QLB7k7n5flEqEWKcwUQEX1I.O5DCFwjlYU=='
      );
      expect(options.clientId).to.equal(
        '3MVG9SemV5D80oBfPBCgboxuJ9cOMLWNM1DDOZ8zgvJGsz13H3J66coUBCFF3N0zEgLYijlkqeWk4ot_Q2.4o='
      );
      expect(options.clientSecret).to.equal('438437816653243682==');
      expect(options.loginUrl).to.equal('https://test.my.salesforce.com');
    });

    it('should parse an id, secret, and token that include = for padding and a port', () => {
      const options = AuthInfo.parseSfdxAuthUrl(
        'force://3MVG9SemV5D80oBfPBCgboxuJ9cOMLWNM1DDOZ8zgvJGsz13H3J66coUBCFF3N0zEgLYijlkqeWk4ot_Q2.4o=:438437816653243682==:5Aep861_OKMvio5gy8xCNsXxybPdupY9fVEZyeVOvb4kpOZx5Z1QLB7k7n5flEqEWKcwUQEX1I.O5DCFwjlYU==@test.my.salesforce.com:6101'
      );

      expect(options.refreshToken).to.equal(
        '5Aep861_OKMvio5gy8xCNsXxybPdupY9fVEZyeVOvb4kpOZx5Z1QLB7k7n5flEqEWKcwUQEX1I.O5DCFwjlYU=='
      );
      expect(options.clientId).to.equal(
        '3MVG9SemV5D80oBfPBCgboxuJ9cOMLWNM1DDOZ8zgvJGsz13H3J66coUBCFF3N0zEgLYijlkqeWk4ot_Q2.4o='
      );
      expect(options.clientSecret).to.equal('438437816653243682==');
      expect(options.loginUrl).to.equal('https://test.my.salesforce.com:6101');
    });

    it('should parse the correct url with client secret', () => {
      const options = AuthInfo.parseSfdxAuthUrl(
        'force://3MVG9SemV5D80oBfPBCgboxuJ9cOMLWNM1DDOZ8zgvJGsz13H3J66coUBCFF3N0zEgLYijlkqeWk4ot_Q2.4o:438437816653243682:5Aep861_OKMvio5gy8xCNsXxybPdupY9fVEZyeVOvb4kpOZx5Z1QLB7k7n5flEqEWKcwUQEX1I.O5DCFwjlYUB.@test.my.salesforce.com'
      );

      expect(options.refreshToken).to.equal(
        '5Aep861_OKMvio5gy8xCNsXxybPdupY9fVEZyeVOvb4kpOZx5Z1QLB7k7n5flEqEWKcwUQEX1I.O5DCFwjlYUB.'
      );
      expect(options.clientId).to.equal(
        '3MVG9SemV5D80oBfPBCgboxuJ9cOMLWNM1DDOZ8zgvJGsz13H3J66coUBCFF3N0zEgLYijlkqeWk4ot_Q2.4o'
      );
      expect(options.clientSecret).to.equal('438437816653243682');
      expect(options.loginUrl).to.equal('https://test.my.salesforce.com');
    });

    it('should throw with incorrect url', () => {
      try {
        shouldThrowSync(() =>
          AuthInfo.parseSfdxAuthUrl(
            'PlatformCLI::5Aep861_OKMvio5gy8xCNsXxybPdupY9fVEZyeVOvb4kpOZx5Z1QLB7k7n5flEqEWKcwUQEX1I.O5DCFwjlYUB.@test.my.salesforce.com'
          )
        );
      } catch (e) {
        expect((e as Error).name).to.equal('INVALID_SFDX_AUTH_URL');
      }
    });
  });

  describe('Handle User HTTP Get Errors', () => {
    let authCodeConfig: { authCode: string; loginUrl: string };

    beforeEach(() => {
      authCodeConfig = {
        authCode: testOrg.authcode,
        loginUrl: testOrg.loginUrl,
      };

      // Stub the http requests (OAuth2.requestToken() and the request for the username)
      postParamsStub.resolves({
        access_token: testOrg.accessToken,
        instance_url: testOrg.instanceUrl,
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
        refresh_token: testOrg.refreshToken,
      });
    });

    it('user get returns 403 with body of json array', async () => {
      const responseBody = {
        statusCode: 403,
        body: JSON.stringify([
          {
            message: 'The REST API is not enabled for this Organization',
            errorCode: 'RESTAPINOTENABLED',
          },
        ]),
      };
      stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').resolves(responseBody);
      try {
        await shouldThrow(AuthInfo.create({ oauth2Options: authCodeConfig }));
      } catch (err) {
        expect(err).to.have.property('message').to.include('The REST API is not enabled for this Organization');
      }
    });

    it('user get returns 403 with body of json map', async () => {
      const responseBody = {
        statusCode: 403,
        body: JSON.stringify({
          message: 'The REST API is not enabled for this Organization',
          errorCode: 'RESTAPINOTENABLED',
        }),
      };
      stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').resolves(responseBody);
      try {
        await shouldThrow(AuthInfo.create({ oauth2Options: authCodeConfig }));
      } catch (err) {
        expect(err).to.have.property('message').to.include('The REST API is not enabled for this Organization');
      }
    });

    it('user get returns 403 with string body', async () => {
      const responseBody = {
        statusCode: 403,
        body: 'The REST API is not enabled for this Organization',
      };
      stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').resolves(responseBody);
      try {
        await shouldThrow(AuthInfo.create({ oauth2Options: authCodeConfig }));
      } catch (err) {
        expect(err).to.have.property('message').to.include('The REST API is not enabled for this Organization');
      }
    });

    it('user get returns server error with no body', async () => {
      const responseBody = { statusCode: 500 };
      stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').resolves(responseBody);
      try {
        await shouldThrow(AuthInfo.create({ oauth2Options: authCodeConfig }));
      } catch (err) {
        expect(err).to.have.property('message').to.include('UNKNOWN');
      }
    });

    it('user get returns server error with html body', async () => {
      const responseBody = {
        statusCode: 500,
        body: '<html lang=""><body>Server error occurred, please contact Salesforce Support if the error persists</body></html>',
      };
      stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').resolves(responseBody);
      try {
        await shouldThrow(AuthInfo.create({ oauth2Options: authCodeConfig }));
      } catch (err) {
        expect(err).to.have.property('message').to.include('Server error occurred');
      }
    });
  });

  describe('getDevHubAuthInfos', () => {
    let adminTestData: MockTestOrgData;
    let user1: MockTestOrgData;

    beforeEach(async () => {
      adminTestData = new MockTestOrgData();
      user1 = new MockTestOrgData();
    });

    it('should not find a dev hub when no authInfos exist', async () => {
      stubMethod($$.SANDBOX, AuthInfo, 'listAllAuthorizations').resolves([]);
      const result = await AuthInfo.getDevHubAuthInfos();
      expect(result).to.have.lengthOf(0);
    });

    it('should not find a dev hub when one auth info exists that is not a dev hub', async () => {
      await $$.stubAuths(user1);
      const result = await AuthInfo.getDevHubAuthInfos();
      expect(result).to.have.lengthOf(0);
    });

    it('should find a dev hub', async () => {
      adminTestData.makeDevHub();
      await $$.stubAuths(adminTestData, user1);
      const result = await AuthInfo.getDevHubAuthInfos();
      expect(result).to.have.lengthOf(1);
    });
  });

  describe('identifyPossibleScratchOrgs', () => {
    let adminTestData: MockTestOrgData;
    let user1: MockTestOrgData;

    beforeEach(async () => {
      adminTestData = new MockTestOrgData();
      user1 = new MockTestOrgData();
    });

    it('should skip entirely when SF_SKIP_SCRATCH_ORG_CHECK is set', async () => {
      try {
        process.env.SF_SKIP_SCRATCH_ORG_CHECK = 'true';
        await $$.stubAuths(adminTestData, user1);

        const authInfo = await AuthInfo.create({
          username: user1.username,
        });

        const determineOrgStub = stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
        const listAllAuthsStub = stubMethod($$.SANDBOX, AuthInfo, 'listAllAuthorizations');
        const authInfoSaveStub = stubMethod($$.SANDBOX, AuthInfo.prototype, 'save');

        await AuthInfo.identifyPossibleScratchOrgs({ orgId: user1.orgId }, authInfo);
        expect(determineOrgStub.callCount).to.be.equal(0);
        expect(listAllAuthsStub.callCount).to.be.equal(0);
        expect(authInfoSaveStub.callCount).to.be.equal(0);
      } finally {
        delete process.env.SF_SKIP_SCRATCH_ORG_CHECK;
      }
    });

    it('should not update auth file - no dev hubs', async () => {
      await $$.stubAuths(adminTestData, user1);

      const authInfo = await AuthInfo.create({
        username: user1.username,
      });

      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
      const listAllAuthsStub = stubMethod($$.SANDBOX, AuthInfo, 'listAllAuthorizations').resolves([]);
      const queryScratchOrgStub = stubMethod($$.SANDBOX, AuthInfo, 'queryScratchOrg');
      const authInfoSaveStub = stubMethod($$.SANDBOX, AuthInfo.prototype, 'save');
      stubMethod($$.SANDBOX, Org.prototype, 'querySandboxProcessByOrgId').throws();

      await AuthInfo.identifyPossibleScratchOrgs({ orgId: user1.orgId }, authInfo);
      expect(listAllAuthsStub.callCount).to.be.equal(1);
      expect(queryScratchOrgStub.callCount).to.be.equal(0);
      expect(authInfoSaveStub.callCount).to.be.equal(0);
    });

    it('should not update auth file - state already known', async () => {
      adminTestData.makeDevHub();
      user1.isScratchOrg = true;
      user1.devHubUsername = adminTestData.username;

      await $$.stubAuths(adminTestData, user1);

      const authInfo = await AuthInfo.create({
        username: user1.username,
      });

      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
      const listAllAuthsStub = stubMethod($$.SANDBOX, AuthInfo, 'listAllAuthorizations');
      const queryScratchOrgStub = stubMethod($$.SANDBOX, AuthInfo, 'queryScratchOrg');
      const authInfoSaveStub = stubMethod($$.SANDBOX, AuthInfo.prototype, 'save');
      stubMethod($$.SANDBOX, Org.prototype, 'querySandboxProcessByOrgId').throws();

      await AuthInfo.identifyPossibleScratchOrgs(authInfo.getFields(), authInfo);
      expect(listAllAuthsStub.callCount).to.be.equal(0);
      expect(queryScratchOrgStub.callCount).to.be.equal(0);
      expect(authInfoSaveStub.callCount).to.be.equal(0);
    });

    it('should not update auth file - no fields.orgId', async () => {
      adminTestData.makeDevHub();
      user1.isScratchOrg = true;
      // @ts-expect-error - operand must be optional
      delete user1.orgId;
      user1.devHubUsername = adminTestData.username;

      await $$.stubAuths(adminTestData, user1);
      const authInfo = await AuthInfo.create({
        username: user1.username,
      });

      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
      const listAllAuthsSpy = spyMethod($$.SANDBOX, AuthInfo, 'listAllAuthorizations');
      const queryScratchOrgStub = stubMethod($$.SANDBOX, AuthInfo, 'queryScratchOrg');
      const authInfoSaveStub = stubMethod($$.SANDBOX, AuthInfo.prototype, 'save');
      stubMethod($$.SANDBOX, Org.prototype, 'querySandboxProcessByOrgId').throws();

      await AuthInfo.identifyPossibleScratchOrgs(authInfo.getFields(), authInfo);
      expect(listAllAuthsSpy.callCount).to.be.equal(0);
      expect(queryScratchOrgStub.callCount).to.be.equal(0);
      expect(authInfoSaveStub.callCount).to.be.equal(0);
    });

    it('should use lightweight DevHub lookup when determineOrg identifies a scratch org', async () => {
      adminTestData.makeDevHub();
      await $$.stubAuths(adminTestData, user1);

      const authInfo = await AuthInfo.create({
        username: user1.username,
      });

      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').callsFake(async (ai: AuthInfo) => {
        ai.update({ isScratch: true });
      });
      const listAllAuthsStub = stubMethod($$.SANDBOX, AuthInfo, 'listAllAuthorizations');
      const queryScratchOrgStub = stubMethod($$.SANDBOX, AuthInfo, 'queryScratchOrg').resolves({
        ExpirationDate: '2026-12-01',
      });
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'save').resolves();

      await AuthInfo.identifyPossibleScratchOrgs({ orgId: user1.orgId }, authInfo);
      expect(listAllAuthsStub.callCount).to.be.equal(0);
      expect(queryScratchOrgStub.callCount).to.be.greaterThan(0);
    });

    it('should skip expensive scan when determineOrg identifies a sandbox', async () => {
      await $$.stubAuths(adminTestData, user1);

      const authInfo = await AuthInfo.create({
        username: user1.username,
      });

      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').callsFake(async (ai: AuthInfo) => {
        ai.update({ isSandbox: true });
      });
      const listAllAuthsStub = stubMethod($$.SANDBOX, AuthInfo, 'listAllAuthorizations');
      const authInfoSaveStub = stubMethod($$.SANDBOX, AuthInfo.prototype, 'save');

      await AuthInfo.identifyPossibleScratchOrgs({ orgId: user1.orgId }, authInfo);
      expect(listAllAuthsStub.callCount).to.be.equal(0);
      expect(authInfoSaveStub.callCount).to.be.equal(0);
    });

    it('should update auth file as a scratch org', async () => {
      adminTestData.makeDevHub();

      await $$.stubAuths(adminTestData, user1);

      const authInfo = await AuthInfo.create({
        username: user1.username,
      });

      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
      // provide a DevHub entry marked as scratch so it only appears in hubAuthInfos, not possibleProdOrgs
      const hubEntry = {
        orgId: adminTestData.orgId,
        username: adminTestData.username,
        oauthMethod: 'jwt' as const,
        aliases: null,
        configs: null,
        isDevHub: true,
        isScratchOrg: true,
        isExpired: false,
      };
      stubMethod($$.SANDBOX, AuthInfo, 'listAllAuthorizations').resolves([hubEntry]);
      const queryScratchOrgStub = stubMethod($$.SANDBOX, AuthInfo, 'queryScratchOrg').resolves({
        Id: '123',
        ExpirationDate: '2020-01-01',
      });
      const authInfoSaveStub = stubMethod($$.SANDBOX, AuthInfo.prototype, 'save');

      await AuthInfo.identifyPossibleScratchOrgs(authInfo.getFields(), authInfo);
      expect(queryScratchOrgStub.callCount).to.be.equal(1);
      expect(authInfoSaveStub.callCount).to.be.equal(1);
    });

    it('should call listAllAuthorizations only once (single-pass)', async () => {
      adminTestData.makeDevHub();

      await $$.stubAuths(adminTestData, user1);

      const authInfo = await AuthInfo.create({
        username: user1.username,
      });

      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
      const hubEntry = {
        orgId: adminTestData.orgId,
        username: adminTestData.username,
        oauthMethod: 'jwt' as const,
        aliases: null,
        configs: null,
        isDevHub: true,
        isScratchOrg: true,
        isExpired: false,
      };
      const listAllAuthsStub = stubMethod($$.SANDBOX, AuthInfo, 'listAllAuthorizations').resolves([hubEntry]);
      stubMethod($$.SANDBOX, AuthInfo, 'queryScratchOrg').resolves({
        Id: '123',
        ExpirationDate: '2020-01-01',
      });
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'save');

      await AuthInfo.identifyPossibleScratchOrgs(authInfo.getFields(), authInfo);
      expect(listAllAuthsStub.callCount).to.be.equal(1);
    });

    it('should stop querying after first DevHub match', async () => {
      adminTestData.makeDevHub();

      await $$.stubAuths(adminTestData, user1);

      const authInfo = await AuthInfo.create({
        username: user1.username,
      });

      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
      const multipleHubs = [
        {
          orgId: '00D000000000001',
          username: 'hub1@test.org',
          oauthMethod: 'jwt' as const,
          aliases: null,
          configs: null,
          isDevHub: true,
          isScratchOrg: true,
          isExpired: false,
        },
        {
          orgId: '00D000000000002',
          username: 'hub2@test.org',
          oauthMethod: 'jwt' as const,
          aliases: null,
          configs: null,
          isDevHub: true,
          isScratchOrg: true,
          isExpired: false,
        },
        {
          orgId: '00D000000000003',
          username: 'hub3@test.org',
          oauthMethod: 'jwt' as const,
          aliases: null,
          configs: null,
          isDevHub: true,
          isScratchOrg: true,
          isExpired: false,
        },
      ];
      stubMethod($$.SANDBOX, AuthInfo, 'listAllAuthorizations').resolves(multipleHubs);
      const queryScratchOrgStub = stubMethod($$.SANDBOX, AuthInfo, 'queryScratchOrg').resolves({
        Id: '123',
        ExpirationDate: '2020-01-01',
      });
      const authInfoSaveStub = stubMethod($$.SANDBOX, AuthInfo.prototype, 'save');

      await AuthInfo.identifyPossibleScratchOrgs(authInfo.getFields(), authInfo);
      // all 3 start concurrently so queryScratchOrg is called for each, but save only runs once
      expect(queryScratchOrgStub.callCount).to.be.greaterThanOrEqual(1);
      expect(authInfoSaveStub.callCount).to.be.equal(1);
    });

    it('should update auth file as a sandbox from possible prod orgs', async () => {
      adminTestData.makeDevHub();

      await $$.stubAuths(adminTestData, user1);

      const authInfo = await AuthInfo.create({
        username: user1.username,
      });

      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
      const stateAggregator = await StateAggregator.getInstance();
      const stateAggregatorStub = stubMethod($$.SANDBOX, StateAggregator, 'getInstance');
      const sandboxSetStub = stubMethod($$.SANDBOX, stateAggregator.sandboxes, 'set');
      const sandboxWriteStub = stubMethod($$.SANDBOX, stateAggregator.sandboxes, 'write');
      stateAggregatorStub.resolves(stateAggregator);
      const prodOrg = {
        orgId: adminTestData.orgId,
        username: adminTestData.username,
        oauthMethod: 'jwt' as const,
        aliases: null,
        configs: null,
        isDevHub: false,
        isScratchOrg: false,
        isSandbox: false,
        isExpired: false,
      };
      stubMethod($$.SANDBOX, AuthInfo, 'listAllAuthorizations').resolves([prodOrg]);
      const authInfoSaveStub = stubMethod($$.SANDBOX, AuthInfo.prototype, 'save').resolves();
      const queryScratchOrgStub = stubMethod($$.SANDBOX, AuthInfo, 'queryScratchOrg');
      const queryScratchOrgError = new Error('not a scratch org');
      queryScratchOrgError.name = 'SingleRecordQuery_NoRecords';
      queryScratchOrgStub.throws(queryScratchOrgError);
      const sbxQueryStub = stubMethod($$.SANDBOX, Org.prototype, 'querySandboxProcessByOrgId');
      sbxQueryStub.resolves({
        Id: '0GRB0000000L0ZVOA0',
        Status: 'Completed',
        SandboxName: 'TestSandbox',
        SandboxInfoId: '0GQB0000000PCOdOAO',
        LicenseType: 'DEVELOPER',
        CreatedDate: '2021-01-22T22:49:52.000+0000',
      });

      // pass a sandbox-like instanceUrl so the sandbox identification path runs
      const fields = { ...authInfo.getFields(), instanceUrl: 'https://myorg--dev.sandbox.my.salesforce.com' };
      await AuthInfo.identifyPossibleScratchOrgs(fields, authInfo);

      expect(authInfoSaveStub.callCount).to.be.equal(2);
      expect(authInfoSaveStub.secondCall.args[0]).to.have.property('isSandbox', true);
      expect(authInfoSaveStub.secondCall.args[0]).to.have.property('isScratch', false);
      expect(sandboxSetStub.calledOnce).to.be.true;
      expect(sandboxSetStub.firstCall.args[0]).to.equal(authInfo.getFields().orgId);
      expect(sandboxSetStub.firstCall.args[1]).to.have.property('prodOrgUsername', adminTestData.username);
      expect(sandboxWriteStub.calledOnce).to.be.true;
      expect(sandboxWriteStub.firstCall.args[0]).to.equal(authInfo.getFields().orgId);
    });

    it('should skip sandbox identification for non-sandbox URLs', async () => {
      await $$.stubAuths(adminTestData, user1);

      const authInfo = await AuthInfo.create({
        username: user1.username,
      });

      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
      const prodOrg = {
        orgId: adminTestData.orgId,
        username: adminTestData.username,
        oauthMethod: 'jwt' as const,
        aliases: null,
        configs: null,
        isDevHub: false,
        isScratchOrg: false,
        isSandbox: false,
        isExpired: false,
      };
      stubMethod($$.SANDBOX, AuthInfo, 'listAllAuthorizations').resolves([prodOrg]);
      const authInfoSaveStub = stubMethod($$.SANDBOX, AuthInfo.prototype, 'save');
      const sbxQueryStub = stubMethod($$.SANDBOX, Org.prototype, 'querySandboxProcessByOrgId');

      // non-sandbox URL: sandbox identification should be skipped
      const fields = { ...authInfo.getFields(), instanceUrl: 'https://myorg.my.salesforce.com' };
      await AuthInfo.identifyPossibleScratchOrgs(fields, authInfo);

      expect(sbxQueryStub.callCount).to.be.equal(0);
      expect(authInfoSaveStub.callCount).to.be.equal(0);
    });

    it('should detect pre-enhanced-domain sandbox URLs via -- separator', async () => {
      await $$.stubAuths(adminTestData, user1);

      const authInfo = await AuthInfo.create({
        username: user1.username,
      });

      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();
      const prodOrg = {
        orgId: adminTestData.orgId,
        username: adminTestData.username,
        oauthMethod: 'jwt' as const,
        aliases: null,
        configs: null,
        isDevHub: false,
        isScratchOrg: false,
        isSandbox: false,
        isExpired: false,
      };
      stubMethod($$.SANDBOX, AuthInfo, 'listAllAuthorizations').resolves([prodOrg]);
      const sbxQueryStub = stubMethod($$.SANDBOX, Org.prototype, 'querySandboxProcessByOrgId');
      sbxQueryStub.resolves({
        Id: '0GRB0000000L0ZVOA0',
        Status: 'Completed',
        SandboxName: 'TestSandbox',
        SandboxInfoId: '0GQB0000000PCOdOAO',
        LicenseType: 'DEVELOPER',
        CreatedDate: '2021-01-22T22:49:52.000+0000',
      });

      // pre-enhanced-domain sandbox URL (contains -- but no .sandbox.)
      const fields = { ...authInfo.getFields(), instanceUrl: 'https://myorg--dev.my.salesforce.com' };
      await AuthInfo.identifyPossibleScratchOrgs(fields, authInfo);

      // sandbox identification path should run (sbxQueryStub called)
      expect(sbxQueryStub.callCount).to.be.equal(1);
    });
  });

  describe('determineIfDevHub', () => {
    it('should return true if request succeeds', async () => {
      const httpRequestStub = stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').resolves({
        statusCode: 200,
        body: JSON.stringify([]),
      });
      const authInfo = await AuthInfo.create({ username: testOrg.username });
      // @ts-expect-error because private method
      expect(await authInfo.determineIfDevHub(testOrg.instanceUrl, testOrg.accessToken)).to.be.true;
      const requestedUrl = httpRequestStub
        .getCalls()
        .map((c) => c.args[0].url as string)
        .find((u) => u.includes('/query?q='))!;
      expect(requestedUrl.startsWith(`${testOrg.instanceUrl}/services/data/`)).to.be.true;
    });

    describe('API version', () => {
      const queryUrl = (stub: sinon.SinonStub): string =>
        stub
          .getCalls()
          .map((c) => c.args[0].url as string)
          .find((u) => u.includes('/query?q='))!;

      afterEach(() => {
        delete process.env.SF_ORG_API_VERSION;
      });

      it('uses the configured org-api-version', async () => {
        process.env.SF_ORG_API_VERSION = '60.0';
        const httpRequestStub = stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').resolves({
          statusCode: 200,
          body: JSON.stringify([]),
        });
        const authInfo = await AuthInfo.create({ username: testOrg.username });
        // @ts-expect-error because private method
        await authInfo.determineIfDevHub(testOrg.instanceUrl, testOrg.accessToken);
        expect(queryUrl(httpRequestStub)).to.include('/services/data/v60.0/query');
      });

      it('uses the latest version supported by the org when none is configured', async () => {
        const httpRequestStub = stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').callsFake(
          (req: { url: string }) =>
            Promise.resolve({
              statusCode: 200,
              body: req.url.endsWith('/services/data')
                ? JSON.stringify([{ version: '59.0' }, { version: '64.0' }, { version: '9.0' }])
                : JSON.stringify([]),
            })
        );
        const authInfo = await AuthInfo.create({ username: testOrg.username });
        // @ts-expect-error because private method
        await authInfo.determineIfDevHub(testOrg.instanceUrl, testOrg.accessToken);
        expect(queryUrl(httpRequestStub)).to.include('/services/data/v64.0/query');
      });

      it('falls back to v60.0 when the latest version cannot be determined', async () => {
        const httpRequestStub = stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').callsFake(
          (req: { url: string }) =>
            req.url.endsWith('/services/data')
              ? Promise.reject(new Error('boom'))
              : Promise.resolve({ statusCode: 200, body: JSON.stringify([]) })
        );
        const authInfo = await AuthInfo.create({ username: testOrg.username });
        // @ts-expect-error because private method
        await authInfo.determineIfDevHub(testOrg.instanceUrl, testOrg.accessToken);
        expect(queryUrl(httpRequestStub)).to.include('/services/data/v60.0/query');
      });

      it('uses the configured version for the User sobject request in retrieveUserInfo', async () => {
        process.env.SF_ORG_API_VERSION = '60.0';
        const httpRequestStub = stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').callsFake(
          (req: { url: string }) =>
            Promise.resolve({
              statusCode: 200,
              body: req.url.includes('/oauth2/userinfo')
                ? JSON.stringify({ user_id: '005xx', organization_id: '00Dxx' })
                : JSON.stringify({ Username: 'a@b.c' }),
            })
        );
        const authInfo = await AuthInfo.create({ username: testOrg.username });
        // @ts-expect-error because private method
        await authInfo.retrieveUserInfo(testOrg.instanceUrl, testOrg.accessToken);
        const urls = httpRequestStub.getCalls().map((c) => c.args[0].url as string);
        expect(urls.some((u) => u.includes('/services/data/v60.0/sobjects/User/005xx'))).to.be.true;
        expect(urls.some((u) => u.includes('v51.0'))).to.be.false;
      });
    });

    describe('configured API version newer than the org supports', () => {
      afterEach(() => {
        delete process.env.SF_ORG_API_VERSION;
      });

      it('retries determineIfDevHub once with the latest supported version after a 404', async () => {
        process.env.SF_ORG_API_VERSION = '69.0';
        const httpRequestStub = stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').callsFake(
          (req: { url: string }) => {
            if (req.url.endsWith('/services/data')) {
              return Promise.resolve({
                statusCode: 200,
                body: JSON.stringify([{ version: '67.0' }, { version: '68.0' }]),
              });
            }
            return Promise.resolve(
              req.url.includes('/v69.0/')
                ? { statusCode: 404, body: JSON.stringify([{ errorCode: 'NOT_FOUND' }]) }
                : { statusCode: 200, body: JSON.stringify({ records: [] }) }
            );
          }
        );
        const authInfo = await AuthInfo.create({ username: testOrg.username });
        // @ts-expect-error because private method
        expect(await authInfo.determineIfDevHub(testOrg.instanceUrl, testOrg.accessToken)).to.be.true;
        const urls = httpRequestStub.getCalls().map((c) => c.args[0].url as string);
        expect(urls.filter((u) => u.includes('/query?q='))).to.have.length(2);
        expect(urls.some((u) => u.includes('/v68.0/query'))).to.be.true;
      });

      it('retries the User request in retrieveUserInfo with the latest supported version after a 404', async () => {
        process.env.SF_ORG_API_VERSION = '69.0';
        const httpRequestStub = stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').callsFake(
          (req: { url: string }) => {
            if (req.url.includes('/oauth2/userinfo')) {
              return Promise.resolve({
                statusCode: 200,
                body: JSON.stringify({ user_id: '005xx', organization_id: '00Dxx' }),
              });
            }
            if (req.url.endsWith('/services/data')) {
              return Promise.resolve({ statusCode: 200, body: JSON.stringify([{ version: '68.0' }]) });
            }
            return Promise.resolve(
              req.url.includes('/v69.0/')
                ? { statusCode: 404, body: JSON.stringify([{ message: 'nope' }]) }
                : { statusCode: 200, body: JSON.stringify({ Username: 'a@b.c' }) }
            );
          }
        );
        const authInfo = await AuthInfo.create({ username: testOrg.username });
        // @ts-expect-error because private method
        const info = await authInfo.retrieveUserInfo(testOrg.instanceUrl, testOrg.accessToken);
        expect(info?.username).to.equal('a@b.c');
        const urls = httpRequestStub.getCalls().map((c) => c.args[0].url as string);
        expect(urls.some((u) => u.includes('/v68.0/sobjects/User/005xx'))).to.be.true;
      });

      it('does not retry when no version is configured', async () => {
        const httpRequestStub = stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').callsFake(
          (req: { url: string }) =>
            Promise.resolve(
              req.url.endsWith('/services/data')
                ? { statusCode: 200, body: JSON.stringify([{ version: '68.0' }]) }
                : { statusCode: 404, body: '[]' }
            )
        );
        const authInfo = await AuthInfo.create({ username: testOrg.username });
        // @ts-expect-error because private method
        expect(await authInfo.determineIfDevHub(testOrg.instanceUrl, testOrg.accessToken)).to.be.false;
        const urls = httpRequestStub.getCalls().map((c) => c.args[0].url as string);
        expect(urls.filter((u) => u.includes('/query?q='))).to.have.length(1);
      });
    });

    it('should return false if request returns 400', async () => {
      stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').resolves({
        statusCode: 400,
        body: JSON.stringify([]),
      });
      const authInfo = await AuthInfo.create({ username: testOrg.username });
      // @ts-expect-error because private method
      expect(await authInfo.determineIfDevHub(testOrg.instanceUrl, testOrg.accessToken)).to.be.false;
    });

    it('should return false if request fails', async () => {
      stubMethod($$.SANDBOX, Transport.prototype, 'httpRequest').throws();
      const authInfo = await AuthInfo.create({ username: testOrg.username });
      // @ts-expect-error because private method
      expect(await authInfo.determineIfDevHub(testOrg.instanceUrl, testOrg.accessToken)).to.be.false;
    });
  });

  describe('loadDecryptedAuthFromConfig', () => {
    const expectedErrorName = 'NamedOrgNotFoundError';
    it('should throw error if no auth file is found', async () => {
      try {
        const authInfo = await AuthInfo.create({ username: testOrg.username });
        // @ts-expect-error because private method
        await shouldThrow(authInfo.loadDecryptedAuthFromConfig('DOES_NOT_EXIST'));
      } catch (e) {
        expect(e).to.have.property('name', expectedErrorName);
      }
    });
  });

  describe('SF_SCRATCH_SIGNUP_CONNECTED_APP bypasses parent auth loading', () => {
    it('should not throw NamedOrgNotFoundError when parent is not in cache', async () => {
      stubMethod($$.SANDBOX, AuthInfo.prototype, 'determineIfDevHub').resolves(false);
      stubMethod($$.SANDBOX, determineOrgModule, 'determineOrg').resolves();

      process.env.SF_SCRATCH_SIGNUP_CONNECTED_APP = 'PlatformCLI';

      postParamsStub.callsFake(() => ({
        access_token: testOrg.accessToken,
        instance_url: testOrg.instanceUrl,
        refresh_token: testOrg.refreshToken,
        id: '00DAuthInfoTest_orgId/005AuthInfoTest_userId',
      }));

      try {
        const authInfo = await AuthInfo.create({
          username: testOrg.username,
          parentUsername: 'nonexistent-parent@hub.org',
          oauth2Options: {
            loginUrl: testOrg.instanceUrl,
            authCode: testOrg.authcode,
          },
        });
        expect(authInfo.isRefreshTokenFlow()).to.be.true;
      } finally {
        delete process.env.SF_SCRATCH_SIGNUP_CONNECTED_APP;
      }
    });
  });
});

describe('AuthInfo No fs mock', () => {
  const $$ = new TestContext();

  const TEST_KEY = {
    service: 'sfdx',
    account: 'local',
    key: '8e8fd1e6dc06a37bf420898dbc3ee35c',
  };

  beforeEach(() => {
    // Testing crypto functionality, so restore global stubs.
    $$.SANDBOX.restore();
    $$.SANDBOXES.CRYPTO.restore();
    $$.SANDBOXES.CONFIG.restore();
    $$.SANDBOXES.ORGS.restore();

    stubMethod($$.SANDBOX, Crypto.prototype, 'getKeyChain').callsFake(() =>
      Promise.resolve({
        setPassword: () => Promise.resolve(),
        getPassword: (data: JsonMap, cb: (val1: AnyJson, key: string) => {}) => cb(null, TEST_KEY.key),
      })
    );
  });

  it('missing config', async () => {
    const expectedErrorName = 'NamedOrgNotFoundError';
    try {
      await shouldThrow(AuthInfo.create({ username: 'does_not_exist@gb.com' }));
    } catch (e) {
      expect(e).to.have.property('name', expectedErrorName);
    }
  });

  it('invalid devhub username', async () => {
    const expectedErrorName = 'NamedOrgNotFoundError';
    stubMethod($$.SANDBOX, suggestion, 'findSuggestion').returns('doe_not_exist@gb.com');
    try {
      await shouldThrow(AuthInfo.create({ username: 'does_not_exist@gb.com', isDevHub: true }));
    } catch (e) {
      expect(e).to.have.property('name', expectedErrorName);
      expect(e).to.have.property('message', 'No authorization information found for does_not_exist@gb.com.');
      expect(e).to.have.property('actions');
      expect((e as SfError).actions).to.deep.equal([
        'It looks like you mistyped the username or alias. Did you mean "doe_not_exist@gb.com"?',
      ]);
    }
  });

  it('invalid devhub username without suggestion', async () => {
    const expectedErrorName = 'NamedOrgNotFoundError';
    stubMethod($$.SANDBOX, suggestion, 'findSuggestion').returns('');
    try {
      await shouldThrow(AuthInfo.create({ username: 'does_not_exist@gb.com', isDevHub: true }));
    } catch (e) {
      expect(e).to.have.property('name', expectedErrorName);
      expect(e).to.have.property('message', 'No authorization information found for does_not_exist@gb.com.');
      expect(e).to.have.property('actions');
      expect((e as SfError).actions).to.equal(undefined);
    }
  });
});
