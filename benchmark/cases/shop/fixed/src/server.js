import { createApp } from './app.js';

const port = Number(process.env.PORT || 3000);
const { app } = createApp({ databasePath: process.env.DATABASE_PATH || 'shop.db' });

app.listen(port, () => {
  console.log(`Shop API listening on http://localhost:${port}`);
});
