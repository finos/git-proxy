/**
 * Copyright 2026 GitProxy Contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import {
  MongoClient,
  Db,
  Collection,
  Filter,
  Document,
  FindOptions,
  MongoClientOptions,
} from 'mongodb';
import { getDatabase } from '../../config';
import type { Options } from '../../config/generated/config';
import MongoDBStore from 'connect-mongo';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';

// Check for deprecated options (from mongodb 5 and earlier)
const REMOVED_CLIENT_OPTIONS = ['useNewUrlParser', 'useUnifiedTopology'];

export const toClientOptions = (options?: Options): MongoClientOptions | undefined => {
  if (!options) return options;

  const clientOptions: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(options)) {
    if (REMOVED_CLIENT_OPTIONS.includes(key)) {
      console.warn(
        `[mongo] Ignoring sink option "${key}": it is not supported by the MongoDB driver and should be removed from your config`,
      );
    } else {
      clientOptions[key] = value;
    }
  }

  const { authMechanismProperties } = options;
  if (authMechanismProperties?.AWS_CREDENTIAL_PROVIDER) {
    clientOptions.authMechanismProperties = {
      ...authMechanismProperties,
      AWS_CREDENTIAL_PROVIDER: fromNodeProviderChain(),
    };
  }

  return clientOptions as MongoClientOptions;
};

const getMongoDatabase = () => {
  const dbConfig = getDatabase();
  if (dbConfig.type !== 'mongo') {
    throw new Error(`MongoDB helper requires a mongo sink, got '${dbConfig.type}'`);
  }
  return dbConfig;
};

let _db: Db | null = null;
let _client: MongoClient | null = null;

export const resetConnection = async (): Promise<void> => {
  if (_client) {
    await _client.close();
    _client = null;
    _db = null;
  }
};

export const getDb = (): Db | null => _db;

export const connect = async <T extends Document = Document>(
  collectionName: string,
): Promise<Collection<T>> => {
  //retrieve config at point of use (rather than import)
  const dbConfig = getMongoDatabase();
  const connectionString = dbConfig.connectionString;
  const options = dbConfig.options;

  if (!_db) {
    if (!connectionString) {
      throw new Error('MongoDB connection string is not provided');
    }

    _client = new MongoClient(connectionString, toClientOptions(options));
    await _client.connect();
    _db = _client.db();
  }

  return _db.collection<T>(collectionName);
};

export const findDocuments = async <T>(
  collectionName: string,
  filter: Filter<Document> = {},
  options: FindOptions = {},
): Promise<T[]> => {
  const collection = await connect(collectionName);
  return collection.find(filter, options).toArray() as Promise<T[]>;
};

export const findOneDocument = async <T>(
  collectionName: string,
  filter: Filter<Document> = {},
  options: FindOptions = {},
): Promise<T | null> => {
  const collection = await connect(collectionName);
  return (await collection.findOne(filter, options)) as T | null;
};

export const getSessionStore = () => {
  //retrieve config at point of use (rather than import)
  const dbConfig = getMongoDatabase();
  const connectionString = dbConfig.connectionString;
  return new MongoDBStore({
    mongoUrl: connectionString,
    collectionName: 'user_session',
    mongoOptions: toClientOptions(dbConfig.options),
  });
};
