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
import { parseJson } from '@salesforce/kit';
import { ensureString } from '@salesforce/ts-types';
import { fs } from '../fs/fs';
import { SfProjectJson, isPackagingDirectory } from '../sfProject';
import { WebOAuthServer } from '../webOAuthServer';
import { Messages } from '../messages';
import { SfError } from '../sfError';
import { CONFIGURATION_BUNDLES, ScratchOrgDef, ScratchOrgDefSchema } from '../schema/project-scratch-def/scratchOrgDef';
import { Lifecycle } from '../lifecycleEvents';
import { Org } from './org';
import { ScratchOrgInfo } from './scratchOrgTypes';
import { ScratchOrgFeatureDeprecation } from './scratchOrgFeatureDeprecation';
import { DEFAULT_CONNECTED_APP_INFO } from './authInfo';

Messages.importMessagesDirectory(__dirname);
const messages = Messages.loadMessages('@salesforce/core', 'scratchOrgInfoGenerator');

type PartialScratchOrgInfo = Pick<
  ScratchOrgInfo,
  | 'ConnectedAppConsumerKey'
  | 'AuthCode'
  | 'Snapshot'
  | 'Status'
  | 'LoginUrl'
  | 'SignupEmail'
  | 'SignupUsername'
  | 'SignupInstance'
  | 'Username'
>;

export type ScratchOrgInfoPayload = {
  orgName: string;
  package2AncestorIds: string;
  features: string | string[];
  connectedAppConsumerKey: string;
  namespace?: string;
  connectedAppCallbackUrl: string;
  durationDays: number;
  configurationBundle?: string;
  edition?: string;
  hasSampleData?: boolean;
} & PartialScratchOrgInfo;

const SNAPSHOT_UNSUPPORTED_OPTIONS = [
  'features',
  'orgPreferences',
  'edition',
  'sourceOrg',
  'settingsPath',
  'releaseVersion',
];

// Rules for configuration bundles (the bundle list itself lives in the schema file).
// The backend remains the source of truth; these checks only give faster, clearer errors.
const CONFIGURATION_BUNDLE_EDITIONS = ['developer', 'enterprise'];
const CONFIGURATION_BUNDLE_UNSUPPORTED_OPTIONS = ['snapshot', 'sourceOrg', 'template'];

const validateConfigurationBundle = (scratchOrgInfoPayload: ScratchOrgInfoPayload): void => {
  const { configurationBundle, edition, hasSampleData } = scratchOrgInfoPayload;

  if (
    typeof configurationBundle !== 'string' ||
    !(CONFIGURATION_BUNDLES as readonly string[]).includes(configurationBundle.toUpperCase())
  ) {
    throw messages.createError('unsupportedConfigurationBundle', [
      String(configurationBundle),
      CONFIGURATION_BUNDLES.join(', '),
    ]);
  }

  // Conflicts come before the edition check: a snapshot request has no edition, and "requires edition" would
  // point the user in the wrong direction.
  const payload = scratchOrgInfoPayload as unknown as Record<string, unknown>;
  const conflictingOptions = CONFIGURATION_BUNDLE_UNSUPPORTED_OPTIONS.filter((option) => payload[option]);
  // hasSampleData defaults to false, so only an explicit true is a conflict
  if (hasSampleData === true) {
    conflictingOptions.push('hasSampleData');
  }
  if (conflictingOptions.length > 0) {
    throw messages.createError('configurationBundleConflict', [configurationBundle, conflictingOptions.join(', ')]);
  }

  if (!edition) {
    throw messages.createError('configurationBundleRequiresEdition', [configurationBundle]);
  }

  // After a schema warning the raw input passes through, so edition may not be a string
  if (typeof edition !== 'string' || !CONFIGURATION_BUNDLE_EDITIONS.includes(edition.toLowerCase())) {
    throw messages.createError('unsupportedConfigurationBundleEdition', [configurationBundle, String(edition)]);
  }
};

// A validator function to ensure any options parameters entered by the user adhere
// to a allowlist of valid option settings. Because org:create allows options to be
// input either key=value pairs or within the definition file, this validator is
// executed within the ctor and also after parsing/normalization of the definition file.
const optionsValidator = (key: string, scratchOrgInfoPayload: ScratchOrgInfoPayload): void => {
  if (key.toLowerCase() === 'durationdays') {
    throw new SfError('unrecognizedScratchOrgOption', 'durationDays');
  }

  if (key.toLowerCase() === 'snapshot') {
    // optionsValidator runs once per key. Check the bundle first here, so a bundle plus a snapshot gives the same
    // error whichever key comes first in the payload.
    if ('configurationBundle' in scratchOrgInfoPayload) {
      validateConfigurationBundle(scratchOrgInfoPayload);
    }

    const foundInvalidFields = SNAPSHOT_UNSUPPORTED_OPTIONS.filter(
      (invalidField) => invalidField in scratchOrgInfoPayload
    );

    if (foundInvalidFields.length > 0) {
      throw new SfError(
        messages.getMessage('unsupportedSnapshotOrgCreateOptions', [foundInvalidFields.join(', ')]),
        'orgSnapshot'
      );
    }
  }

  if (key.toLowerCase() === 'configurationbundle') {
    validateConfigurationBundle(scratchOrgInfoPayload);
  }
};

/**
 * Generates the package2AncestorIds scratch org property
 *
 * @param scratchOrgInfo - the scratchOrgInfo passed in by the user
 * @param projectJson - sfProjectJson
 * @param hubOrg - the hub org, in case we need to do queries
 */
export const getAncestorIds = async (
  scratchOrgInfo: ScratchOrgInfoPayload,
  projectJson: SfProjectJson,
  hubOrg: Org
): Promise<string> => {
  if (Reflect.has(scratchOrgInfo, 'package2AncestorIds')) {
    throw new SfError(messages.getMessage('Package2AncestorsIdsKeyNotSupportedError'), 'DeprecationError');
  }
  const packagesWithAncestors = (await projectJson.getPackageDirectories())
    .filter(isPackagingDirectory)
    // check that the package has any ancestor types (id or version)
    .filter((packageDir) => packageDir.ancestorId ?? packageDir.ancestorVersion);
  if (packagesWithAncestors.length === 0) {
    return '';
  }
  const ancestorIds = await Promise.all(
    packagesWithAncestors.map(async (packageDir) => {
      // ancestorID can be 05i, or 04t, alias; OR "ancestorVersion": "4.6.0.1"
      // according to docs, 05i is not ok: https://developer.salesforce.com/docs/atlas.en-us.sfdx_dev.meta/sfdx_dev/sfdx_dev2gp_config_file.htm

      // package can be an ID, but not according to docs
      const packageAliases = projectJson.get('packageAliases') as Record<string, string>;
      const packageId = packageAliases[ensureString(packageDir.package)] ?? packageDir.package;

      // Handle HIGHEST and NONE in ancestor(Version|Id).
      // Precedence chain: NONE -> HIGHEST -> ancestorVersion & ancestoryId
      if (packageDir.ancestorVersion === 'NONE' || packageDir.ancestorId === 'NONE') {
        return '';
      } else if (packageDir.ancestorVersion === 'HIGHEST' || packageDir.ancestorId === 'HIGHEST') {
        const query =
          'SELECT Id FROM Package2Version ' +
          `WHERE Package2Id = '${packageId}' AND IsReleased = True AND IsDeprecated = False AND PatchVersion = 0 ` +
          'ORDER BY MajorVersion Desc, MinorVersion Desc, PatchVersion Desc, BuildNumber Desc LIMIT 1';
        try {
          return (await hubOrg.getConnection().singleRecordQuery<{ Id: string }>(query, { tooling: true })).Id;
        } catch (err) {
          if (packageDir.ancestorVersion === 'HIGHEST') {
            throw new SfError(
              messages.getMessage('NoMatchingAncestorError', [packageDir.ancestorVersion, packageDir.package]),
              'NoMatchingAncestorError',
              [messages.getMessage('AncestorNotReleasedError', [packageDir.ancestorVersion])]
            );
          } else {
            throw new SfError(
              messages.getMessage('NoMatchingAncestorIdError', [packageDir.ancestorId, packageDir.package]),
              'NoMatchingAncestorIdError',
              [messages.getMessage('AncestorNotReleasedError', [packageDir.ancestorId])]
            );
          }
        }
      }

      if (packageDir.ancestorVersion) {
        if (!/^[0-9]+.[0-9]+.[0-9]+(.[0-9]+)?$/.test(packageDir.ancestorVersion)) {
          throw messages.createError('InvalidAncestorVersionFormatError', [packageDir.ancestorVersion]);
        }

        const [major, minor, patch] = packageDir.ancestorVersion.split('.');
        let releasedAncestor;
        try {
          releasedAncestor = await hubOrg
            .getConnection()
            .singleRecordQuery<{ Id: string; IsReleased: boolean }>(
              `SELECT Id, IsReleased FROM Package2Version WHERE Package2Id = '${packageId}' AND MajorVersion = ${major} AND MinorVersion = ${minor} AND PatchVersion = ${patch} and IsReleased = true`,
              { tooling: true }
            );
        } catch (err) {
          throw new SfError(
            messages.getMessage('NoMatchingAncestorError', [packageDir.ancestorVersion, packageDir.package]),
            'NoMatchingAncestorError',
            [messages.getMessage('AncestorNotReleasedError', [packageDir.ancestorVersion])]
          );
        }
        if (packageDir.ancestorId && packageDir.ancestorId !== releasedAncestor.Id) {
          throw messages.createError('AncestorIdVersionMismatchError', [
            packageDir.ancestorVersion,
            packageDir.ancestorId,
          ]);
        }

        return releasedAncestor.Id;
      }

      if (packageDir?.ancestorId?.startsWith('05i')) {
        // if it's already a 05i return it, otherwise query for it
        return packageDir.ancestorId;
      }
      if (packageDir?.ancestorId?.startsWith('04t')) {
        // query for the Id
        return (
          await hubOrg
            .getConnection()
            .singleRecordQuery<{ Id: string }>(
              `SELECT Id FROM Package2Version WHERE SubscriberPackageVersionId = '${packageDir.ancestorId}'`,
              { tooling: true }
            )
        ).Id;
      }
      // ancestorID can be an alias; get it from projectJson
      if (packageDir.ancestorId && packageAliases?.[packageDir.ancestorId]) {
        return packageAliases[packageDir.ancestorId];
      }
      throw new SfError(`Invalid ancestorId ${packageDir.ancestorId ?? '<undefined>'}`, 'InvalidAncestorId');
    })
  );

  // strip out '' due to NONE
  return Array.from(new Set(ancestorIds.filter((id) => id !== ''))).join(';');
};

/**
 * Takes in a scratchOrgInfo and fills in the missing fields
 *
 * @param hubOrg the environment hub org
 * @param scratchOrgInfoPayload - the scratchOrgInfo passed in by the user
 * @param nonamespace create the scratch org with no namespace
 * @param ignoreAncestorIds true if the sfdx-project.json ancestorId keys should be ignored
 */
export const generateScratchOrgInfo = async ({
  hubOrg,
  scratchOrgInfoPayload,
  nonamespace,
  ignoreAncestorIds,
}: {
  hubOrg: Org;
  scratchOrgInfoPayload: ScratchOrgInfoPayload;
  nonamespace?: boolean;
  ignoreAncestorIds?: boolean;
}): Promise<ScratchOrgInfoPayload> => {
  let sfProject!: SfProjectJson;
  try {
    sfProject = await SfProjectJson.create({});
  } catch (e) {
    // project is not required
  }

  const { namespace: originalNamespace, ...payload } = scratchOrgInfoPayload;

  const namespace = originalNamespace ?? sfProject?.get('namespace');

  return {
    ...payload,
    orgName: scratchOrgInfoPayload.orgName ?? 'Company',
    connectedAppCallbackUrl:
      process.env.SF_SCRATCH_SIGNUP_CALLBACK_URL ??
      `http://localhost:${await WebOAuthServer.determineOauthPort()}/OauthRedirect`,
    ...(!nonamespace && namespace ? { namespace } : {}),
    connectedAppConsumerKey:
      scratchOrgInfoPayload.connectedAppConsumerKey ??
      process.env.SF_SCRATCH_SIGNUP_CONNECTED_APP ??
      hubOrg.getConnection().getAuthInfoFields().clientId ??
      DEFAULT_CONNECTED_APP_INFO.clientId,
    package2AncestorIds:
      !ignoreAncestorIds && sfProject?.hasPackages()
        ? await getAncestorIds(scratchOrgInfoPayload, sfProject, hubOrg)
        : '',
  };
};

/**
 * Returns a valid signup json
 *
 * definitionjson org definition in JSON format
 * definitionfile path to an org definition file
 * connectedAppConsumerKey The connected app consumer key. May be null for JWT OAuth flow.
 * durationdays duration of the scratch org (in days) (default:1, min:1, max:30)
 * nonamespace create the scratch org with no namespace
 * noancestors do not include second-generation package ancestors in the scratch org
 * orgConfig overrides definitionjson
 *
 * @returns scratchOrgInfoPayload: ScratchOrgInfoPayload;
 ignoreAncestorIds: boolean;
 warnings: string[];
 */
export const getScratchOrgInfoPayload = async (options: {
  durationDays: number;
  definitionjson?: string;
  definitionfile?: string;
  connectedAppConsumerKey?: string;
  nonamespace?: boolean;
  noancestors?: boolean;
  orgConfig?: Record<string, unknown>;
}): Promise<{
  scratchOrgInfoPayload: ScratchOrgInfoPayload;
  ignoreAncestorIds: boolean;
  warnings: string[];
}> => {
  let warnings: string[] = [];

  // Merge after all validations complete

  const scratchOrgInfoPayload: ScratchOrgInfoPayload = {
    ...(options.definitionfile ? await parseDefinitionFile(options.definitionfile) : {}),
    ...(options.definitionjson
      ? await validateInputDef(JSON.parse(options.definitionjson) as Record<string, unknown>, 'definitionjson')
      : {}),
    ...(options.orgConfig ? await validateInputDef(options.orgConfig, 'orgConfig') : {}),
  } as ScratchOrgInfoPayload;

  // scratchOrgInfoPayload must be heads down camelcase.
  Object.keys(scratchOrgInfoPayload).forEach((key) => {
    if (key[0].toUpperCase() === key[0]) {
      throw new SfError('InvalidJsonCasing', key);
    }
  });

  // Now run the fully resolved user input against the validator
  Object.keys(scratchOrgInfoPayload).forEach((key) => {
    optionsValidator(key, scratchOrgInfoPayload);
  });

  // The value is validated case-insensitively. Send the canonical upper-case form to the Dev Hub.
  if (typeof scratchOrgInfoPayload.configurationBundle === 'string') {
    scratchOrgInfoPayload.configurationBundle = scratchOrgInfoPayload.configurationBundle.toUpperCase();
  }

  if (options.connectedAppConsumerKey) {
    scratchOrgInfoPayload.connectedAppConsumerKey = options.connectedAppConsumerKey;
  }

  scratchOrgInfoPayload.durationDays = options.durationDays;

  // Throw warnings for deprecated scratch org features.
  const scratchOrgFeatureDeprecation = new ScratchOrgFeatureDeprecation();

  // convert various supported array and string formats to a semi-colon-delimited string
  if (scratchOrgInfoPayload.features) {
    if (typeof scratchOrgInfoPayload.features === 'string') {
      scratchOrgInfoPayload.features = scratchOrgInfoPayload.features.split(/[;,]/);
    }
    warnings = scratchOrgFeatureDeprecation.getFeatureWarnings(scratchOrgInfoPayload.features);
    scratchOrgInfoPayload.features = scratchOrgInfoPayload.features.map((feature: string) => feature.trim());
    scratchOrgInfoPayload.features = scratchOrgFeatureDeprecation
      .filterDeprecatedFeatures(scratchOrgInfoPayload.features)
      .join(';');
  }

  return {
    scratchOrgInfoPayload,
    // Ignore ancestor ids only when 'nonamespace' or 'noancestors' options are specified
    ignoreAncestorIds: options.nonamespace ?? options.noancestors ?? false,
    warnings,
  };
};

/**
 * Validates input definition objects (definitionjson or orgConfig) against schema
 * Emits warnings if validation issues are found
 */
const validateInputDef = async (
  input: Record<string, unknown>,
  source: string
): Promise<ScratchOrgDef | Record<string, unknown>> => {
  const result = ScratchOrgDefSchema.safeParse(input);
  if (!result.success) {
    const errorMessages = result.error.issues.map((err) => `${err.path.join('.')}: ${err.message}`).join('\n');
    await Lifecycle.getInstance().emitWarning(
      `Scratch org definition validation issues in ${source}:\n${errorMessages}`
    );
    return input;
  }

  return result.data;
};

const parseDefinitionFile = async (definitionFile: string): Promise<ScratchOrgDef | Record<string, unknown>> => {
  try {
    const fileData = await fs.promises.readFile(definitionFile, 'utf8');
    const defFileContents = parseJson(fileData) as Record<string, unknown>;
    // remove key '$schema' from the definition file
    delete defFileContents['$schema'];

    // Validate with zod schema and emit warnings if there are issues
    const result = ScratchOrgDefSchema.safeParse(defFileContents);
    if (!result.success) {
      const errorMessages = result.error.issues.map((err) => `${err.path.join('.')}: ${err.message}`).join('\n');
      await Lifecycle.getInstance().emitWarning(
        `Scratch org definition validation issues in ${definitionFile}:\n${errorMessages}`
      );
      return defFileContents;
    } else {
      return result.data;
    }
  } catch (err) {
    const error = err as Error;
    if (error.name === 'JsonParseError') {
      throw new SfError(`An error occurred parsing ${definitionFile}`);
    }
    throw SfError.wrap(error);
  }
};
