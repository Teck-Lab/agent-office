import test from 'node:test';
import assert from 'node:assert/strict';
import { sampleResources } from '../integrations/omp/resources.mjs';

test('sandbox counters report CPU over an interval and current memory and disk usage', () => {
  const values = new Map([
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
