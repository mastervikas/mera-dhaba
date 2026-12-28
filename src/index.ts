import { MongoClient } from 'mongodb';
import { createApp } from './app.ts';

const uri = process.env.MONGODB_URI;
if (!uri) {
  console.error('MONGODB_URI set nahi hai. .env.example dekho.');
  process.exit(1);
}
const port = Number(process.env.PORT) || 4100;

const client = await new MongoClient(uri).connect();
// A trailing slash is easy to paste along, but browsers never send one.
const origins = (process.env.ALLOWED_ORIGINS ?? '').split(',').map((o) => o.trim().replace(/\/+$/, '')).filter(Boolean);
const app = await createApp(client.db(), origins);
app.listen(port, '0.0.0.0', () => console.log(`Mera Dhaba API: http://localhost:${port}`));
