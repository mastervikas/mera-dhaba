// Runs the API with a temporary local database, to try accounts and staff phones.
// Everything saved online is gone when it stops.
import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createApp } from '../src/app.ts';

const mongo = await MongoMemoryServer.create();
const client = await new MongoClient(mongo.getUri('demo')).connect();
const port = Number(process.env.PORT) || 4100;
(await createApp(client.db())).listen(port, () => console.log(`Demo (temporary database): http://localhost:${port}`));
