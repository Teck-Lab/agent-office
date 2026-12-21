import test from 'node:test';
import assert from 'node:assert/strict';
import { sampleResources } from '../integrations/omp/resources.mjs';

test('sandbox counters report CPU over an interval and current memory and disk usage', () => {
  const values = new Map([
    ['/proc/self/cgroup', '0::/\n'],
    ['/sys/fs/cgroup/cpu.stat', 'usage_usec 2500000\n'],
    ['/sys/fs/cgroup/cpu.max', '200000 100000\n'],
    ['/sys/fs/cgroup/memory.current', '1073741824\n'],
    ['/sys/fs/cgroup/memory.max', '4294967296\n'],
  ]);
  const result = sampleResources({ at: 1000, usage: 1500000 }, {
    read: path => values.get(path), now: () => 2000,
    statfs: () => ({ blocks: 100n, bfree: 60n, bsize: 1024n }),
  });
  assert.equal(result.resources.cpuCores, 1);
  assert.equal(result.resources.cpuLimitCores, 2);
  assert.equal(result.resources.memoryBytes, 1073741824);
  assert.equal(result.resources.diskUsedBytes, 40960);
  assert.equal(result.resources.diskTotalBytes, 102400);
});

test('Docker Sandboxes reports the worker totals across execs, excluding other workers', () => {
  const worker = '/docker/' + 'a'.repeat(64);
  const counters = { 'cpu.stat': 'usage_usec 4000000\n', 'cpu.max': 'max 100000',
    'memory.current': '12345678', 'memory.max': 'max' };
  const { resources } = sampleResources({ at: 1000, usage: 1000000 }, {
    read(path) {
      if (path === '/proc/self/cgroup') return '0::' + worker + '/sailor-exec-1234\n';
      assert.ok(path.startsWith('/sys/fs/cgroup' + worker + '/'));
      return counters[path.split('/').at(-1)];
    },
    now: () => 2000, statfs: () => ({ blocks: 10n, bfree: 4n, bsize: 1024n }),
  });
  assert.equal(resources.cpuCores, 3);
  assert.equal(resources.memoryBytes, 12345678);
  assert.equal(resources.memoryLimitBytes, undefined);
  assert.equal(resources.cpuLimitCores, undefined);
});
