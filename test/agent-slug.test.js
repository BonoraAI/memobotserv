import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { agentFolderBase, assignAgentFolders, catalogFolder } from '../src/agent-slug.js';
import { logicalId } from '../src/model.js';
import { projectSnapshot } from '../src/sync-export.js';
import { createOpenBotSkillRoot } from './openbot-skill-fixtures.js';

const firstId = 'agent-12345678-1234-4234-8234-1234abcdef12';
const secondId = 'agent-22345678-1234-4234-8234-5678abcdef12';
const thirdId = 'agent-32345678-1234-4234-8234-5678abcdef34';

test('gera uma base portátil a partir do nome e recua para agente quando necessário', () => {
  assert.equal(agentFolderBase('  São João & Lúcia 🧪 _ Núcleo  '), 'sao-joao-lucia-nucleo');
  assert.equal(agentFolderBase('Ação'), agentFolderBase('Ação'.normalize('NFD')));
  assert.equal(agentFolderBase('🧪 / --'), 'agente');
  assert.equal(agentFolderBase('AUX'), 'agente');
  assert.equal(agentFolderBase('Com1'), 'agente');
  assert.equal(agentFolderBase(`${'a'.repeat(63)} & Núcleo`), 'a'.repeat(63));
});

test('resolve colisões entre slugs gerados e preserva bases diretas únicas', () => {
  const profiles = [
    { id: secondId, name: 'Équipe' },
    { id: thirdId, name: 'Equipe abcdef12' },
    { id: firstId, name: 'Equipe' },
  ];
  const expected = [
    [firstId, 'equipe-abcdef12-2'],
    [secondId, 'equipe-abcdef12-3'],
    [thirdId, 'equipe-abcdef12'],
  ];
  assert.deepEqual([...assignAgentFolders(profiles)], expected);
  assert.deepEqual([...assignAgentFolders(profiles.reverse())], expected);
});

test('reserva o catálogo, qualquer pasta legada e espaço para o sufixo', () => {
  const reservedId = 'agent-62345678-1234-4234-8234-5678abcdef98';
  const fullName = 'a'.repeat(80);
  const folders = assignAgentFolders([
    { id: firstId, name: reservedId },
    { id: secondId, name: catalogFolder },
    { id: thirdId, name: fullName },
  ], { occupied: new Map([['a'.repeat(64), null]]) });
  assert.equal(folders.get(firstId), `${reservedId}-abcdef12`);
  assert.equal(folders.get(secondId), `${catalogFolder}-abcdef12`);
  assert.equal(folders.get(thirdId), `${'a'.repeat(55)}-abcdef34`);
  assert.ok([...folders.values()].every(folder => logicalId.safeParse(folder).success));
});

test('evita pastas remotas de outros donos e conserva sufixos compatíveis em atualizações', () => {
  const profiles = [{ id: firstId, name: 'Equipe' }];
  const occupied = new Map([['Equipe', secondId], ['equipe-abcdef12', null]]);
  const previous = assignAgentFolders(profiles, { occupied });
  assert.equal(previous.get(firstId), 'equipe-abcdef12-2');
  const assigned = new Map([['equipe-abcdef12-2', firstId]]);
  assert.deepEqual(assignAgentFolders(profiles, { occupied: assigned, previous }), previous);
  assert.equal(assignAgentFolders([{ id: firstId, name: 'Pesquisa' }], { occupied: assigned, previous }).get(firstId), 'pesquisa');
  assert.equal(assignAgentFolders(profiles, { occupied: new Map([['equipe-abcdef12-2', null]]), previous })
    .get(firstId), 'equipe');
});

test('reconhece o sufixo em um nome truncado e mantém a pasta direta do dono anterior', () => {
  const name = 'a'.repeat(70);
  const truncated = `${'a'.repeat(53)}-abcdef12-4`;
  const previous = new Map([[firstId, truncated], [thirdId, 'equipe']]);
  const occupied = new Map([[truncated, firstId], ['equipe', thirdId]]);
  const folders = assignAgentFolders([
    { id: firstId, name }, { id: secondId, name: 'Équipe' }, { id: thirdId, name: 'Equipe' },
  ], { occupied, previous });
  assert.deepEqual([...folders], [[firstId, truncated], [secondId, 'equipe-abcdef12'], [thirdId, 'equipe']]);
});

test('projeta todos os documentos na pasta nomeada e lê as fontes pelo ID estável', async t => {
  const fixture = new URL('./fixtures/', import.meta.url);
  const roots = {
    agents: fileURLToPath(new URL('openbot-agents/', fixture)),
    skills: await createOpenBotSkillRoot(t),
  };
  const snapshot = JSON.parse(readFileSync(new URL('openbot-snapshot.json', fixture), 'utf8'));
  const [agent] = snapshot.agents;
  const projected = await projectSnapshot(snapshot, roots);
  const folder = 'agente-ficticio';
  assert.deepEqual(projected.agentFolders, new Map([[agent.id, folder]]));
  assert.equal(projected.coverage[0].agentId, agent.id);
  const prefix = `agents/${folder}/`;
  const agentDocs = projected.documents.filter(doc => doc.path.startsWith(prefix));
  const relative = agentDocs.map(doc => doc.path.slice(prefix.length));
  assert.equal(agentDocs.length, 6);
  assert.ok(relative.includes('instructions.md'));
  assert.ok(relative.some(path => path.startsWith('memories/')));
  assert.ok(relative.some(path => path.startsWith('learnings/')));
  assert.ok(relative.includes('skills/revisar-relatorios/SKILL.md'));
  assert.ok(relative.includes('skills/revisar-relatorios/referencias/lista.md'));
  const profile = JSON.parse(agentDocs.find(doc => doc.path === `${prefix}profile.json`).content);
  assert.equal(profile.id, agent.id);
  assert.deepEqual(projected.gaps, []);
  const catalogDocs = projected.documents.filter(doc => doc.path.startsWith(`agents/${catalogFolder}/`));
  assert.equal(catalogDocs.length, 3);

  agent.profile.name = 'Analista de Pesquisa';
  const renamed = await projectSnapshot(snapshot, roots);
  const renamedPrefix = 'agents/analista-de-pesquisa/';
  assert.deepEqual(renamed.agentFolders, new Map([[agent.id, 'analista-de-pesquisa']]));
  assert.deepEqual(renamed.documents.filter(doc => doc.path.startsWith(renamedPrefix) &&
    doc.path !== `${renamedPrefix}profile.json`), agentDocs.filter(doc => doc.path !== `${prefix}profile.json`)
    .map(doc => ({ ...doc, path: `${renamedPrefix}${doc.path.slice(prefix.length)}` })));
  assert.deepEqual(renamed.documents.filter(doc => doc.path.startsWith(`agents/${catalogFolder}/`)), catalogDocs);
});
