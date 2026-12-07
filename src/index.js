import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { GitHub } from './github.js';
import { MemobotError, readConfig } from './model.js';
import { createServer } from './server.js';
import { Memobot } from './service.js';

try {
  const settings = readConfig(process.env);
  const github = new GitHub(settings);
  await createServer(new Memobot(settings, github)).connect(new StdioServerTransport());
} catch (error) {
  console.error('memobotserv: ' + (error instanceof MemobotError ? error.message : 'Falha ao iniciar.'));
  process.exitCode = 1;
}
