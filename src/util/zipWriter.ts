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

import { Readable, Writable } from 'node:stream';
import type JSZip from 'jszip';
import { Logger } from '../logger/logger';
import { SfError } from '../sfError';
import { StructuredWriter } from './structuredWriter';

export class ZipWriter extends Writable implements StructuredWriter {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- keeps jszip off the startup path
  private zip: JSZip = (require('jszip') as typeof JSZip)();
  private zipBuffer?: Buffer;
  private logger: Logger;

  public constructor(private readonly rootDestination?: string) {
    super({ objectMode: true });
    const destination = rootDestination ? `for: ${rootDestination}` : 'in memory';
    this.logger = Logger.childFromRoot(this.constructor.name);
    this.logger.debug(`generating zip ${destination}`);
  }

  public get buffer(): Buffer {
    if (!this.zipBuffer) {
      throw new SfError('Must finalize the ZipWriter before getting a buffer');
    }
    return this.zipBuffer;
  }

  public async addToStore(contents: string | Readable | Buffer, path: string): Promise<void> {
    // Ensure only posix paths are added to zip files
    const posixPath = path.replace(/\\/g, '/');
    this.zip.file(posixPath, contents);
    return Promise.resolve();
  }

  public async finalize(): Promise<void> {
    // compression-/speed+ (0)<---(3)---------->(9) compression+/speed-
    // 3 appears to be a decent balance of compression and speed. It felt like
    // higher values = diminishing returns on compression and made conversion slower
    this.zipBuffer = await this.zip.generateAsync({
      type: 'nodebuffer',
      compression: 'DEFLATE',
      compressionOptions: { level: 3 },
    });
    this.logger.debug('Generated zip complete');
  }

  public getDestinationPath(): string | undefined {
    return this.rootDestination;
  }
}
