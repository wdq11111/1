// TensorFlow.js 4.22 WebGPU program. Each group computes one 32 x 32 tile
// of X^T dY for one filter offset and one contiguous range of output pixels.
// The reduction tensor is bounded independently of the batch size.
(function (root) {
  'use strict';
  function filterGradient(tf, x, dy) {
    const [batch, height, width, ci] = x.shape;
    const co = dy.shape[3], pixels = batch * height * width;
    const splits = Math.min(32, Math.ceil(pixels / 128));
    const chunk = Math.ceil(pixels / splits / 8) * 8;
    const program = {
      variableNames: ['inputData', 'delta'],
      outputShape: [splits, 9, ci, co],
      workgroupSize: [8, 8, 1],
      dispatchLayout: { x: [3], y: [2], z: [0, 1] },
      dispatch: [Math.ceil(co / 32), Math.ceil(ci / 32), splits * 9],
      shaderKey: 'gioFilterTile_' + [height, width, ci, co, pixels, chunk].join('_'),
      getUserCode: () => `
        var<workgroup> inputs: array<f32, 256>;
        var<workgroup> deltas: array<f32, 256>;
        fn main() {
          let tap = workgroupId.z % 9u;
          let split = workgroupId.z / 9u;
          let firstI = workgroupId.y * 32u;
          let firstO = workgroupId.x * 32u;
          let col = localId.x * 4u;
          let row = localId.y * 4u;
          var acc: array<vec4<f32>, 4>;
          for (var offset = 0u; offset < ${chunk}u; offset += 8u) {
            let base = split * ${chunk}u + offset;
            let k = base + localId.y;
            let y = i32((k / ${width}u) % ${height}u) + i32(tap / 3u) - 1;
            let x = i32(k % ${width}u) + i32(tap % 3u) - 1;
            let inside = k < ${pixels}u && y >= 0 && y < ${height} && x >= 0 && x < ${width};
            let pixel = (k / ${height*width}u) * ${height*width}u + u32(y * ${width} + x);
            for (var j = 0u; j < 4u; j++) {
              let at = localId.y * 32u + col + j;
              inputs[at] = 0.0;
              deltas[at] = 0.0;
              if (inside && firstI + col + j < ${ci}u) {
                inputs[at] = inputData[pixel * ${ci}u + firstI + col + j];
              }
              if (k < ${pixels}u && firstO + col + j < u32(uniforms.deltaShape.w)) {
                deltas[at] = delta[k * ${co}u + firstO + col + j];
              }
            }
            workgroupBarrier();
            for (var t = 0u; t < 8u; t++) {
              let d = t * 32u + col;
              let v = vec4<f32>(deltas[d], deltas[d+1u], deltas[d+2u], deltas[d+3u]);
              for (var i = 0u; i < 4u; i++) {
                acc[i] += inputs[t * 32u + row + i] * v;
              }
            }
            workgroupBarrier();
          }
          for (var i = 0u; i < 4u; i++) {
            for (var j = 0u; j < 4u; j++) {
              if (firstI + row + i < ${ci}u && firstO + col + j < ${co}u) {
                let at = ((workgroupId.z * ${ci}u + firstI + row + i) * ${co}u) + firstO + col + j;
                result[at] = acc[i][j];
              }
            }
          }
        }`
    };
    const backend = tf.backend();
    const info = backend.runWebGPUProgram(program, [x, dy], 'float32');
    const partial = tf.engine().makeTensorFromTensorInfo(info, backend);
    return tf.reshape(splits === 1 ? partial : tf.sum(partial, 0), [3, 3, ci, co]);
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = filterGradient;
  else root.gioFilterGradient = filterGradient;
})(globalThis);
