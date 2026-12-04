/* Each benchmark path has its own device. The page can terminate a stalled job. */
'use strict';
self.onmessage = async ({ data }) => {
  let device, finished = false;
  const finish = async (message) => {
    if (finished) return;
    finished = true;
    if (device) {
      device.destroy();
      if (data.autoTune) await device.lost;
    }
    self.postMessage(message);
  };
  try {
    if (!navigator.gpu) { self.postMessage({ type: 'unsupported', reason: 'Worker 中没有 WebGPU' }); return; }
    importScripts('tf.min.js?v=13', 'tf-backend-webgpu.min.js?v=13', 'sim.js?v=13',
      'webgpu-gradient.js?v=13', 'webgpu-speed.js?v=13', 'cpu-conv.js?v=13',
      'gm.js?v=13', 'gpu-budget.js?v=13', 'bench.js?v=13');
    if (data.submitBatch) tf.env().set('WEBGPU_DEFERRED_SUBMIT_BATCH_SIZE', data.submitBatch);
    if (!await tf.setBackend('webgpu')) {
      self.postMessage({ type: 'unsupported', reason: 'Worker 中 TF.js 无法启动 WebGPU' }); return;
    }
    await tf.ready();
    device = tf.backend().device;
    device.lost.then(info => {
      if (!finished) finish({ type: 'error', reason: 'GPU 设备丢失：' + (info.message || info.reason) });
    });
    device.addEventListener('uncapturederror', event => {
      if (!finished) finish({ type: 'error', reason: 'WebGPU：' + (event.error?.message || '未捕获错误') });
    });
    const result = await GIOTrainerBench.run(tf, GM, GIOGpuBudget, data, {
      progress: phase => self.postMessage({ type: 'progress', phase }),
      checked: (check, diff) => self.postMessage({ type: 'checked', check: data.kind === 'builtin' ? check : undefined, diff })
    });
    if (!finished) finish({ type: 'done', stats: result.stats });
  } catch (e) {
    if (!finished) finish({ type: device ? 'error' : 'unsupported', reason: String(e.message || e) });
  }
};
