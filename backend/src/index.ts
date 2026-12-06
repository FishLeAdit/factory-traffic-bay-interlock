import { createServer } from './http/server.js';

const PORT = Number(process.env.PORT ?? 3001);

const app = createServer();
app.listen(PORT, () => {
  console.log(`listening on http://localhost:${PORT}`);
});
