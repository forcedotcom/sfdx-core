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

import * as path from 'node:path';
import { isEmpty, env, upperFirst, Duration } from '@salesforce/kit';
import { ensureObject, JsonMap } from '@salesforce/ts-types';
import type * as js2xmlparserType from 'js2xmlparser';
import { Logger } from '../logger/logger';
import { SfError } from '../sfError';
import { StructuredWriter } from '../util/structuredWriter';
import { StatusResult } from '../status/types';
import { PollingClient } from '../status/pollingClient';
import { ZipWriter } from '../util/zipWriter';
import { DirectoryWriter } from '../util/directoryWriter';
import { Lifecycle } from '../lifecycleEvents';
import { Messages } from '../messages';
import { ConfigAggregator } from '../config/configAggregator';
import { ScratchOrgInfo, ObjectSetting } from './scratchOrgTypes';
import { Org } from './org';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- keeps js2xmlparser off the startup path
const js2xmlparser = (): typeof js2xmlparserType => require('js2xmlparser') as typeof js2xmlparserType;

Messages.importMessagesDirectory(__dirname);

export enum RequestStatus {
  Pending = 'Pending',
  InProgress = 'InProgress',
  Succeeded = 'Succeeded',
  SucceededPartial = 'SucceededPartial',
  Failed = 'Failed',
  Canceling = 'Canceling',
  Canceled = 'Canceled',
}
const breakPolling = ['Succeeded', 'SucceededPartial', 'Failed', 'Canceled'];

export type SettingType = {
  members: string[];
  name: 'CustomObject' | 'RecordType' | 'BusinessProcess' | 'Settings';
};

export type PackageFile = {
  '@': {
    xmlns: string;
  };
  types: SettingType[];
  version: string;
};

export const createObjectFileContent = ({
  allRecordTypes = [],
  allBusinessProcesses = [],
  apiVersion,
  settingData,
  objectSettingsData,
}: {
  allRecordTypes?: string[];
  allBusinessProcesses?: string[];
  apiVersion: string;
  settingData?: Record<string, unknown>;
  objectSettingsData?: { [objectName: string]: ObjectSetting };
}): PackageFile => {
  const output = {
    '@': {
      xmlns: 'http://soap.sforce.com/2006/04/metadata',
    },
    types: [] as SettingType[],
  };
  if (settingData) {
    const strings = Object.keys(settingData).map((item) => upperFirst(item).replace('Settings', ''));
    output.types.push({ members: strings, name: 'Settings' });
  }
  if (objectSettingsData) {
    const strings = Object.keys(objectSettingsData).map((item) => upperFirst(item));
    output.types.push({ members: strings, name: 'CustomObject' });

    if (allRecordTypes.length > 0) {
      output.types.push({ members: allRecordTypes, name: 'RecordType' });
    }

    if (allBusinessProcesses.length > 0) {
      output.types.push({ members: allBusinessProcesses, name: 'BusinessProcess' });
    }
  }
  return { ...output, ...{ version: apiVersion } };
};

const calculateBusinessProcess = (
  objectName: string,
  defaultRecordType: string,
  capitalizeBusinessProcess: boolean
): Array<string | null> => {
  let businessProcessName = null;
  let businessProcessPicklistVal = null;
  // These four objects require any record type to specify a "business process"--
  // a restricted set of items from a standard picklist on the object.
  if (['Case', 'Lead', 'Opportunity', 'Solution'].includes(objectName)) {
    businessProcessName = capitalizeBusinessProcess
      ? `${upperFirst(defaultRecordType)}Process`
      : `${defaultRecordType}Process`;
    switch (objectName) {
      case 'Case':
        businessProcessPicklistVal = 'New';
        break;
      case 'Lead':
        businessProcessPicklistVal = 'Open - Not Contacted';
        break;
      case 'Opportunity':
        businessProcessPicklistVal = 'Prospecting';
        break;
      case 'Solution':
        businessProcessPicklistVal = 'Draft';
    }
  }
  return [businessProcessName, businessProcessPicklistVal];
};

export const createRecordTypeAndBusinessProcessFileContent = (
  objectName: string,
  json: Record<string, unknown>,
  allRecordTypes: string[],
  allBusinessProcesses: string[],
  capitalizeRecordTypes: boolean
): JsonMap => {
  let output = {
    '@': {
      xmlns: 'http://soap.sforce.com/2006/04/metadata',
    },
  } as JsonMap;
  const name = upperFirst(objectName);
  const sharingModel = json.sharingModel;
  if (sharingModel) {
    output = {
      ...output,
      sharingModel: upperFirst(sharingModel as string),
    };
  }

  const defaultRecordType = capitalizeRecordTypes
    ? upperFirst(json.defaultRecordType as string)
    : json.defaultRecordType;

  if (typeof defaultRecordType === 'string') {
    // We need to keep track of these globally for when we generate the package XML.
    allRecordTypes.push(`${name}.${defaultRecordType}`);
    const [businessProcessName, businessProcessPicklistVal] = calculateBusinessProcess(
      name,
      defaultRecordType,
      capitalizeRecordTypes
    );

    // Create the record type
    const recordTypes = {
      fullName: defaultRecordType,
      label: defaultRecordType,
      active: true,
    };

    output = {
      ...output,
      recordTypes: {
        ...recordTypes,
      },
    };

    if (businessProcessName) {
      // We need to keep track of these globally for the package.xml
      const values: { fullName: string | null; default?: boolean } = {
        fullName: businessProcessPicklistVal,
      };

      if (name !== 'Opportunity') {
        values.default = true;
      }

      allBusinessProcesses.push(`${name}.${businessProcessName}`);
      output = {
        ...output,
        recordTypes: {
          ...recordTypes,
          businessProcess: businessProcessName,
        },
        businessProcesses: {
          fullName: businessProcessName,
          isActive: true,
          values,
        },
      };
    }
  }
  return output;
};

/**
 * Helper class for dealing with the settings that are defined in a scratch definition file.  This class knows how to extract the
 * settings from the definition, how to expand them into a MD directory and how to generate a package.xml.
 */
export default class SettingsGenerator {
  private settingData?: Record<string, unknown>;
  private objectSettingsData?: { [objectName: string]: ObjectSetting };
  private logger: Logger;
  private writer: StructuredWriter;
  private allRecordTypes: string[] = [];
  private allBusinessProcesses: string[] = [];
  private readonly shapeDirName: string;
  private readonly packageFilePath: string;
  private readonly capitalizeRecordTypes: boolean;

  public constructor(options?: {
    mdApiTmpDir?: string;
    shapeDirName?: string;
    asDirectory?: boolean;
    capitalizeRecordTypes?: boolean;
  }) {
    this.logger = Logger.childFromRoot('SettingsGenerator');
    if (options?.capitalizeRecordTypes === undefined) {
      const messages = Messages.loadMessages('@salesforce/core', 'scratchOrgSettingsGenerator');
      void Lifecycle.getInstance().emitWarning(messages.getMessage('noCapitalizeRecordTypeConfigVar'));
      this.capitalizeRecordTypes = true;
    } else {
      this.capitalizeRecordTypes = options.capitalizeRecordTypes;
    }
    // If SFDX_MDAPI_TEMP_DIR is set, copy settings to that dir for people to inspect.
    const mdApiTmpDir = options?.mdApiTmpDir ?? env.getString('SFDX_MDAPI_TEMP_DIR');
    this.shapeDirName = options?.shapeDirName ?? `shape_${Date.now()}`;
    this.packageFilePath = path.join(this.shapeDirName, 'package.xml');
    let storePath;
    if (!options?.asDirectory) {
      storePath = mdApiTmpDir ? path.join(mdApiTmpDir, `${this.shapeDirName}.zip`) : undefined;
      this.writer = new ZipWriter(storePath);
    } else {
      storePath = mdApiTmpDir ? path.join(mdApiTmpDir, this.shapeDirName) : undefined;
      this.writer = new DirectoryWriter(storePath);
    }
  }

  /** extract the settings from the scratch def file, if they are present. */
  // eslint-disable-next-line @typescript-eslint/require-await
  public async extract(scratchDef: ScratchOrgInfo): Promise<{
    settings: Record<string, unknown> | undefined;
    objectSettings: { [objectName: string]: ObjectSetting } | undefined;
  }> {
    this.logger.debug('extracting settings from scratch definition file');
    this.settingData = scratchDef.settings;
    this.objectSettingsData = scratchDef.objectSettings;
    this.logger.debug('settings are', this.settingData);
    return { settings: this.settingData, objectSettings: this.objectSettingsData };
  }

  /** True if we are currently tracking setting or object setting data. */
  public hasSettings(): boolean {
    return !isEmpty(this.settingData) || !isEmpty(this.objectSettingsData);
  }

  /** Create temporary deploy directory used to upload the scratch org shape.
   * This will create the dir, all of the .setting files and minimal object files needed for objectSettings
   */
  public async createDeploy(): Promise<void> {
    const settingsDir = path.join(this.shapeDirName, 'settings');
    const objectsDir = path.join(this.shapeDirName, 'objects');
    await Promise.all([
      this.writeSettingsIfNeeded(settingsDir),
      this.writeObjectSettingsIfNeeded(objectsDir, this.allRecordTypes, this.allBusinessProcesses),
    ]);
  }

  /**
   * Deploys the settings to the org.
   */
  public async deploySettingsViaFolder(
    scratchOrg: Org,
    apiVersion: string,
    timeout: Duration = Duration.minutes(10)
  ): Promise<void> {
    const username = scratchOrg.getUsername();
    const logger = await Logger.child('deploySettingsViaFolder');

    await this.createDeployPackageContents(apiVersion);

    const connection = scratchOrg.getConnection();
    logger.debug(`deploying to apiVersion: ${apiVersion}`);
    connection.setApiVersion(apiVersion);

    // Get org-metadata-rest-deploy from config aggregator
    const restDeploy = (await ConfigAggregator.create()).getPropertyValue<boolean>('org-metadata-rest-deploy');
    logger.debug(`Deploying settings to scratch org using ${restDeploy ? 'REST' : 'SOAP'} API`);

    const { id } = await connection.deploy(this.writer.buffer, { rest: restDeploy });

    logger.debug(`Settings deploy id: ${id}`);

    let result = await connection.metadata.checkDeployStatus(id, undefined, restDeploy);

    const pollingOptions: PollingClient.Options = {
      async poll(): Promise<StatusResult> {
        try {
          result = await connection.metadata.checkDeployStatus(id, true);
          logger.debug(`Deploy id: ${id} status: ${result.status}`);
          if (breakPolling.includes(result.status)) {
            return {
              completed: true,
              payload: result.status,
            };
          }
          return {
            completed: false,
          };
        } catch (error) {
          logger.debug(`An error occurred trying to check deploy id: ${id}`);
          logger.debug(`Error: ${(error as Error).message}`);
          logger.debug('Re-trying deploy check again....');
          return {
            completed: false,
          };
        }
      },
      timeout,
      frequency: Duration.seconds(1),
      timeoutErrorName: 'DeployingSettingsTimeoutError',
    };

    const client = await PollingClient.create(pollingOptions);
    const status = await client.subscribe<string>();

    type FailureMessage = {
      problemType: string;
      fullName: string;
      problem: string;
    };
    if (status !== RequestStatus.Succeeded.toString()) {
      const componentFailures = ensureObject<{
        componentFailures: FailureMessage | FailureMessage[];
      }>(result.details).componentFailures;
      const failures = (Array.isArray(componentFailures) ? componentFailures : [componentFailures])
        .map((failure) => `[${failure.problemType}] ${failure.fullName} : ${failure.problem} `)
        .join('\n');
      throw SfError.create({
        message: `A scratch org was created with username ${
          username ?? '<undefined>'
        }, but the settings failed to deploy due to: \n${failures}`,
        name: 'ProblemDeployingSettings',
        data: { ...result, username },
      });
    }
  }

  public async createDeployPackageContents(apiVersion: string): Promise<void> {
    const packageObjectProps = createObjectFileContent({
      allRecordTypes: this.allRecordTypes,
      allBusinessProcesses: this.allBusinessProcesses,
      apiVersion,
      settingData: this.settingData,
      objectSettingsData: this.objectSettingsData,
    });
    const xml = js2xmlparser().parse('Package', packageObjectProps);
    await this.writer.addToStore(xml, this.packageFilePath);
    await this.writer.finalize();
  }

  public getShapeDirName(): string {
    return this.shapeDirName;
  }

  /**
   * Returns the destination where the writer placed the settings content.
   *
   */
  public getDestinationPath(): string | undefined {
    return this.writer.getDestinationPath();
  }

  private async writeObjectSettingsIfNeeded(
    objectsDir: string,
    allRecordTypes: string[],
    allbusinessProcesses: string[]
  ): Promise<void> {
    if (this.objectSettingsData) {
      await Promise.all(
        Object.entries(this.objectSettingsData).map(([item, value]) => {
          const fileContent = createRecordTypeAndBusinessProcessFileContent(
            item,
            value,
            allRecordTypes,
            allbusinessProcesses,
            this.capitalizeRecordTypes
          );
          const xml = js2xmlparser().parse('CustomObject', fileContent);
          return this.writer.addToStore(xml, path.join(objectsDir, upperFirst(item) + '.object'));
        })
      );
    }
  }

  private async writeSettingsIfNeeded(settingsDir: string): Promise<void> {
    if (this.settingData) {
      await Promise.all(
        Object.entries(this.settingData).map(([item, value]) => {
          const typeName = upperFirst(item);
          const fname = typeName.replace('Settings', '');
          const fileContent = js2xmlparser().parse(typeName, value);
          return this.writer.addToStore(fileContent, path.join(settingsDir, fname + '.settings'));
        })
      );
    }
  }
}
