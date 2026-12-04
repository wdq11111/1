/* FP32 NHWC 3x3 SAME convolution gradients for TF.js WebGPU 4.22. */
(function (root) {
'use strict';

const INPUT_GRAD_FLAG = 'WEBGPU_USE_NAIVE_CONV2D_TRANSPOSE';
const PIXELS_PER_SPLIT = 512;

function available(tf) {
  if (tf.getBackend() !== 'webgpu') return false;
  const backend = tf.backend();
  return tf.version_core === '4.22.0' && !!backend.device &&
    typeof backend.makeTensorInfo === 'function' && typeof backend.runWebGPUProgram === 'function';
}

function run(tf, program, inputs) {
  const backend = tf.backend();
  const info = backend.makeTensorInfo(program.outputShape, 'float32');
  // Track the output before dispatch so tidy can free it even if dispatch throws.
  const output = tf.engine().makeTensorFromTensorInfo(info, backend);
  backend.runWebGPUProgram(program, inputs, 'float32', undefined, info);
  return output;
}

function filterGradient(tf, x, dy) {
  const [batch, height, width, ci] = x.shape;
  const co = dy.shape[3];
  const splits = Math.ceil(batch * height * width / PIXELS_PER_SPLIT);
  const partial = run(tf, {
    variableNames: ['source', 'delta'],
    outputShape: [splits, 9, ci, co],
    dispatchLayout: { x: [3], y: [2], z: [0, 1] },
    workgroupSize: [8, 8, 1],
    dispatch: [Math.ceil(co / 16), Math.ceil(ci / 16), splits * 9],
    shaderKey: 'gioV11FilterTile16',
    getUserCode: () => `
      var<workgroup> xs: array<vec2<f32>, 128>;
      var<workgroup> ds: array<vec2<f32>, 128>;

      fn main() {
        let tap = workgroupId.z % 9u;
        let begin = workgroupId.z / 9u * ${PIXELS_PER_SPLIT}u;
        let height = u32(uniforms.sourceShape.y);
        let width = u32(uniforms.sourceShape.z);
        let ci = u32(uniforms.sourceShape.w);
        let co = u32(uniforms.deltaShape.w);
        let area = height * width;
        let pixels = u32(uniforms.sourceShape.x) * area;
        let inputPair = workgroupId.y * 16u + localId.x * 2u;
        let outputPair = workgroupId.x * 16u + localId.x * 2u;
        let slot = localId.y * 8u + localId.x;
        var row0 = vec2<f32>(0.0);
        var row1 = vec2<f32>(0.0);

        // Each group computes a tile of X^T * dY for one tap and <=512 pixels.
        // A thread loads two pixel rows, then accumulates two input and two
        // output channels. All lanes reach both workgroup barriers.
        for (var offset = 0u; offset < ${PIXELS_PER_SPLIT}u; offset += 16u) {
          let base = begin + offset;
          for (var part = 0u; part < 2u; part += 1u) {
            let pixel = base + localId.y + part * 8u;
            let r = i32((pixel % area) / width) + i32(tap / 3u) - 1;
            let c = i32(pixel % width) + i32(tap % 3u) - 1;
            var a = vec2<f32>(0.0);
            var b = vec2<f32>(0.0);
            if (pixel < pixels) {
              if (inputPair < ci && r >= 0 && r < i32(height) && c >= 0 && c < i32(width)) {
                let at = ((pixel / area) * area + u32(r) * width + u32(c)) * ci + inputPair;
                a.x = source[at];
                if (inputPair + 1u < ci) { a.y = source[at + 1u]; }
              }
              if (outputPair < co) {
                let at = pixel * co + outputPair;
                b.x = delta[at];
                if (outputPair + 1u < co) { b.y = delta[at + 1u]; }
              }
            }
            xs[slot + part * 64u] = a;
            ds[slot + part * 64u] = b;
          }
          workgroupBarrier();
          for (var k = 0u; k < 16u; k += 1u) {
            let a = xs[k * 8u + localId.y];
            let b = ds[k * 8u + localId.x];
            row0 += a.x * b;
            row1 += a.y * b;
          }
          workgroupBarrier();
        }
        let cIn = workgroupId.y * 16u + localId.y * 2u;
        let at = (workgroupId.z * ci + cIn) * co + outputPair;
        if (cIn < ci && outputPair < co) {
          result[at] = row0.x;
          if (outputPair + 1u < co) { result[at + 1u] = row0.y; }
          if (cIn + 1u < ci) {
            result[at + co] = row1.x;
            if (outputPair + 1u < co) { result[at + co + 1u] = row1.y; }
          }
        }
      }`
  }, [x, dy]);

  const weights = 9 * ci * co;
  return run(tf, {
    variableNames: ['partial'],
    outputShape: [3, 3, ci, co],
    dispatchLayout: { x: [0, 1, 2, 3] },
    workgroupSize: [64, 1, 1],
    dispatch: [Math.ceil(weights / 64), 1, 1],
    size: true,
    shaderKey: 'gioV11FilterSum',
    getUserCode: () => `
      fn main(flatIndex: i32) {
        let index = u32(flatIndex);
        if (index >= u32(uniforms.size)) { return; }
        var value = 0.0;
        for (var s = 0u; s < u32(uniforms.partialShape.x); s += 1u) {
          value += partial[s * u32(uniforms.size) + index];
        }
        result[index] = value;
      }`
  }, [partial]);
}

function inputGradient(tf, delta, filter, shape) {
  // Use the vendor's implicit matmul kernel. Restore the flag before leaving
  // this synchronous call, including when allocation or compilation throws.
  const env = tf.env();
  const previous = env.getBool(INPUT_GRAD_FLAG);
  env.set(INPUT_GRAD_FLAG, false);
  try {
    return tf.conv2dTranspose(delta, filter, shape, 1, 'same');
  } finally {
    env.set(INPUT_GRAD_FLAG, previous);
  }
}

function reluGradient(tf, dy, y) {
  return run(tf, {
    variableNames: ['incoming', 'activated'],
    outputShape: dy.shape,
    dispatchLayout: { x: [0, 1, 2, 3] },
    workgroupSize: [128, 1, 1],
    dispatch: [Math.ceil(dy.size / 128), 1, 1],
    size: true,
    shaderKey: 'gioV11MaskedReluGrad',
    getUserCode: () => `
      fn main(flatIndex: i32) {
        let index = u32(flatIndex);
        if (index < u32(uniforms.size)) {
          result[index] = incoming[index] * select(0.0, 1.0, activated[index] > 0.0);
        }
      }`
  }, [dy, y]);
}

const api = { available, filterGradient, inputGradient, reluGradient };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.GIOWebGPUSpeed = api;
})(globalThis);
