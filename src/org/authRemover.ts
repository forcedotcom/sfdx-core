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

import { AsyncOptionalCreatable } from '@salesforce/kit';
import { JsonMap } from '@salesforce/ts-types';
import { ConfigAggregator } from '../config/configAggregator';
import { Logger } from '../logger/logger';
import { Messages } from '../messages';
import { StateAggregator } from '../stateAggregator/stateAggregator';
import { DpopKey } from '../crypto/dpop';
import { OrgConfigProperties } from './orgConfigProperties';
import { AuthFields } from './authInfo';

Messages.importMessagesDirectory(__dirname);
const messages = Messages.loadMessages('@salesforce/core', 'auth');

/**
 * Handles  the removing of authorizations, which includes deleting the auth file
 * in the global .sfdx folder, deleting any configs that are associated with the username/alias,
 * and deleting any aliases associated with the username
 *
 * ```
 * const remover = await AuthRemover.create();
 * await remover.removeAuth('example@mycompany.com');
 * ```
 *
 * ```
 * const remover = await AuthRemover.create();
 * await remover.removeAllAuths();
 * ```
 *
 * ```
 * const remover = await AuthRemover.create();
 * const auth = await remover.findAuth(
 *  example@mycompany.com
 * );
 * await remover.removeAuth(auth.username);
 * ```
 *
 * Pass a `projectPath` to resolve local config from a specific project instead of `process.cwd()`,
 * and `skipCache` to re-read config from disk when the process-cached aggregator can't be trusted:
 *
 * ```
 * const remover = await AuthRemover.create({ projectPath: '/path/to/project', skipCache: true });
 * await remover.removeAuth('example@mycompany.com');
 * ```
 */
export class AuthRemover extends AsyncOptionalCreatable<AuthRemoverOptions> {
  private config!: ConfigAggregator;
  private stateAggregator!: StateAggregator;
  private logger!: Logger;
  private readonly projectPath?: string;
  private readonly skipCache?: boolean;

  public constructor(options?: AuthRemoverOptions) {
    super(options);
    this.projectPath = options?.projectPath;
    this.skipCache = options?.skipCache;
  }

  /**
   * Removes the authentication and any configs or aliases associated with it
   *
   * @param usernameOrAlias the username or alias that you want to remove
   */
  public async removeAuth(usernameOrAlias: string): Promise<void> {
    const username = await this.resolveUsername(usernameOrAlias);
    this.logger.debug(`Removing authorization for user ${username}`);
    await this.unsetConfigValues(username);
    await this.unsetAliases(username);
    await this.removeDpopKey(username);
    await this.stateAggregator.orgs.remove(username);
  }

  /**
   * Removes all authentication files and any configs or aliases associated with them
   */
  public async removeAllAuths(): Promise<void> {
    const auths = this.findAllAuths();
    const usernames = Object.keys(auths);
    for (const username of usernames) {
      // prevent ConfigFile collision bug
      // eslint-disable-next-line no-await-in-loop
      await this.removeAuth(username);
    }
  }

  /**
   * Finds authorization files for username/alias in the global .sfdx folder
   * **Throws** *{@link SfError}{ name: 'TargetOrgNotSetError' }* if no target-org
   * **Throws** *{@link SfError}{ name: 'NamedOrgNotFoundError' }* if specified user is not found
   *
   * @param usernameOrAlias username or alias of the auth you want to find, defaults to the configured target-org
   * @returns {Promise<SfOrg>}
   */
  public async findAuth(usernameOrAlias?: string): Promise<AuthFields> {
    const username = await this.resolveUsername(usernameOrAlias ?? this.getTargetOrg());
    return this.stateAggregator.orgs.get(username, false, true);
  }

  /**
   * Finds all org authorizations in the global info file (.sf/sf.json)
   *
   * @returns {Record<string, AuthFields>}
   */
  public findAllAuths(): Record<string, AuthFields & JsonMap> {
    const orgs = this.stateAggregator.orgs.getAll();
    return orgs.reduce<Record<string, AuthFields & JsonMap>>((x, y) => ({ ...x, [y.username!]: y }), {});
  }

  protected async init(): Promise<void> {
    this.logger = await Logger.child(this.constructor.name);
    this.config = await ConfigAggregator.create(this.projectPath ? { projectPath: this.projectPath } : undefined);
    // ConfigAggregator.create returns a process-cached instance keyed by projectPath, so its
    // in-memory config may be stale (set out of process, or before this call). When the caller
    // can't trust the cache, skipCache re-reads from disk so unsetConfigValues sees current values.
    if (this.skipCache) {
      await this.config.reload();
    }
    this.stateAggregator = await StateAggregator.getInstance();
    await this.stateAggregator.orgs.readAll();
  }

  /**
   * Returns the username for a given alias if the alias exists.
   *
   * @param usernameOrAlias username or alias
   * @returns {Promise<string>}
   */
  // eslint-disable-next-line @typescript-eslint/require-await
  private async resolveUsername(usernameOrAlias: string): Promise<string> {
    return this.stateAggregator.aliases.resolveUsername(usernameOrAlias);
  }

  /**
   * @returns {string}
   */
  private getTargetOrg(): string {
    const targetOrg = this.config.getInfo(OrgConfigProperties.TARGET_ORG).value;
    if (!targetOrg) {
      throw messages.createError('targetOrgNotSet');
    }
    return targetOrg as string;
  }

  /**
   * Returns aliases for provided username
   *
   * @param username username that's been aliased
   * @returns {Promise<string[]>}
   */
  private getAliases(username: string): string[] {
    return this.stateAggregator.aliases.getAll(username);
  }

  /**
   * Unsets any configured values (both global and local) for provided username
   *
   * @param username username that you want to remove from config files
   */
  private async unsetConfigValues(username: string): Promise<void> {
    const aliases = this.getAliases(username);

    this.logger.debug(`Clearing config keys for username ${username} and aliases: ${aliases.join(',')}`);
    const configs = [this.config.getGlobalConfig(), this.config.getLocalConfig()];
    for (const config of configs) {
      if (config) {
        const keysWithUsername = config.getKeysByValue(username) || [];
        const keysWithAlias = aliases
          .map((alias) => config.getKeysByValue(alias))
          .filter((k) => !!k)
          .reduce((x, y) => x.concat(y), []);
        const allKeys = keysWithUsername.concat(keysWithAlias);
        if (allKeys.length) {
          this.logger.debug(`Found these config keys to remove: ${allKeys.join(',')}`);
          allKeys.forEach((key) => {
            try {
              config.unset(key);
            } catch {
              this.logger.debug(`Failed to remove ${key}`);
            }
          });
          // prevent ConfigFile collision bug
          // eslint-disable-next-line no-await-in-loop
          await config.write();
        }
      }
    }
  }

  /**
   * Unsets any aliases for provided username
   *
   * @param username username that you want to remove from aliases
   */
  private async unsetAliases(username: string): Promise<void> {
    this.logger.debug(`Clearing aliases for username: ${username}`);
    const existingAliases = this.getAliases(username);
    if (existingAliases.length === 0) return;

    this.logger.debug(`Found these aliases to remove: ${existingAliases.join(',')}`);
    for (const alias of existingAliases) {
      // eslint-disable-next-line no-await-in-loop
      await this.stateAggregator.aliases.unsetAndSave(alias);
    }
  }

  /**
   * Deletes the authorization's DPoP key, before its auth file, so the key's reference is never lost.
   * A key that another authorization also references is kept, since deleting it would break that authorization.
   */
  private async removeDpopKey(username: string): Promise<void> {
    await removeUnsharedDpopKey(this.stateAggregator, username, this.logger);
  }
}

/**
 * Deletes the DPoP key that a username's auth file references, unless another auth file also references it, since
 * deleting it would break that authorization. Call it before removing the auth file, so the key's reference is never
 * lost. Every auth file must already be read into the state aggregator's cache, for example with `orgs.readAll()`.
 *
 * @param stateAggregator The state aggregator whose cached auth files are checked.
 * @param username The username whose DPoP key is deleted.
 * @param logger Logs a key that is kept because it is shared, or that can't be deleted.
 * @returns Resolves once the key is deleted, kept, or found not to exist.
 * @throws Never. A failure to delete the key is only logged.
 */
export const removeUnsharedDpopKey = async (
  stateAggregator: StateAggregator,
  username: string,
  logger: { warn: (message: string) => unknown }
): Promise<void> => {
  const dpopKeyReference = stateAggregator.orgs.get(username)?.dpopKeyReference;
  if (!dpopKeyReference) return;
  const sharedWith = stateAggregator.orgs
    .getAll()
    .filter((org) => org.username !== username && org.dpopKeyReference === dpopKeyReference)
    .map((org) => org.username);
  if (sharedWith.length > 0) {
    logger.warn(`Keeping the DPoP key for ${username}, since ${sharedWith.join(', ')} also uses it`);
    return;
  }
  try {
    await DpopKey.delete(dpopKeyReference);
  } catch (e) {
    logger.warn(`Unable to delete the DPoP key for ${username}: ${e instanceof Error ? e.message : String(e)}`);
  }
};

export type AuthRemoverOptions = {
  /** an absolute path to the project root, used to resolve local config; defaults to `process.cwd()` */
  projectPath?: string;
  /**
   * re-read config from disk instead of trusting the process-cached ConfigAggregator. Set `true`
   * when the config may have changed out of process or before this call. Defaults to `false`.
   */
  skipCache?: boolean;
};
