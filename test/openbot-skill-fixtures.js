import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const fixture = new URL('./fixtures/', import.meta.url);

export async function createOpenBotSkillRoot(t) {
  const temporary = await realpath(tmpdir());
  const root = await mkdtemp(join(temporary, 'memobot-openbot-skills-'));
  t.after(async () => {
    const canonical = await realpath(root);
    if (canonical !== root || dirname(canonical) !== temporary || !basename(canonical).startsWith('memobot-openbot-skills-')) {
      throw new Error('Unexpected skill fixture directory.');
    }
    await rm(canonical, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const { skillManifests } = JSON.parse(await readFile(new URL('openbot-snapshot.json', fixture), 'utf8'));
  await Promise.all(skillManifests.map(async ({ skillId, version, files }) => {
    const relative = `${skillId}/${version}`;
    const source = new URL(`openbot-skills/${relative}/`, fixture);
    const destination = join(root, skillId, String(version));
    const entries = await Promise.all([...files].sort().map(async file => ({ file, bytes: await readFile(new URL(file, source)) })));
    await mkdir(destination, { recursive: true });
    await writeFile(join(destination, 'bundle.zip'), storedZip(entries), { flag: 'wx' });
  }));
  return root;
}

function storedZip(entries) {
  const files = [];
  const centralDirectory = [];
  let offset = 0;
  for (const { file, bytes } of entries) {
    const name = Buffer.from(file, 'utf8');
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x2821, 12); // 2000-01-01, with time and compression method set to zero.
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(name.length, 26);
    files.push(header, name, bytes);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    // Version needed, flags, method, timestamp, CRC, sizes and name and extra lengths.
    header.copy(central, 6, 4);
    central.writeUInt32LE(offset, 42);
    centralDirectory.push(central, name);
    offset += header.length + name.length + bytes.length;
  }
  const directory = Buffer.concat(centralDirectory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, directory, end]);
}

function crc32(bytes) {
  let checksum = 0xffffffff;
  for (const byte of bytes) {
    checksum ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      checksum = (checksum >>> 1) ^ ((checksum & 1) ? 0xedb88320 : 0);
    }
  }
  return (checksum ^ 0xffffffff) >>> 0;
}
