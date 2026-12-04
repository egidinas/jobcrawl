"""Model split: the dequantisation helper (numpy only). The split itself needs onnx and the model files; it is not run here."""
import unittest

from synthetic import HAVE_NUMPY, NUMPY_REASON


@unittest.skipUnless(HAVE_NUMPY, NUMPY_REASON)
class Dequant(unittest.TestCase):
    def test_nibbles_and_zero_points(self):
        import numpy as np
        from jobcrawl.model.split import dequant
        q = np.full((2, 256), 0x21, np.uint8)               # low nibble 1, high nibble 2, alternating
        zp = np.zeros((2, 8), np.uint8)                       # zero points 0
        scales = np.ones((2, 16), np.float16)
        out = dequant(q, scales, zp, np.array([1]))
        self.assertEqual(out.shape, (1, 512))
        self.assertEqual(float(out[0, 0]), 1.0)
        self.assertEqual(float(out[0, 1]), 2.0)

    def test_zero_point_and_scale_apply_per_block(self):
        import numpy as np
        from jobcrawl.model.split import dequant
        q = np.full((1, 256), 0x55, np.uint8)                 # both nibbles 5
        zp = np.zeros((1, 8), np.uint8)
        zp[0, 0] = 0x10                                       # byte 0 holds two zero points: block 0 = 0 (low nibble), block 1 = 1 (high nibble)
        zp[0, 0] |= 0x01                                      # block 0 = 1
        scales = np.ones((1, 16), np.float16)
        scales[0, 1] = np.float16(2.0)                        # block 1 scaled by 2
        out = dequant(q, scales, zp, np.array([0]))
        self.assertEqual(float(out[0, 0]), 4.0)               # block 0: (5 - 1) * 1
        self.assertEqual(float(out[0, 32]), 8.0)              # block 1: (5 - 1) * 2


@unittest.skipUnless(HAVE_NUMPY, NUMPY_REASON)
class SplitGraphSurgery(unittest.TestCase):
    def test_split_extracts_quantized_table_and_rewires_graph(self):
        import json
        import os
        import shutil
        import sys
        import tempfile
        import types
        from unittest import mock
        import numpy as np
        import jobcrawl.model.split as split_mod

        rows, dim, block = 4, 512, 32
        q_arr = np.full((rows, dim // 2), 0x21, np.uint8)
        sc_arr = np.full((rows, dim // block), 1.5, np.float16)
        zp_arr = np.full((rows, dim // block // 2), 0x11, np.uint8)

        class FakeTensor:
            def __init__(self, name, arr):
                self.name = name
                self.arr = arr
                self.dims = list(arr.shape)

        gbq = types.SimpleNamespace(op_type='GatherBlockQuantized', input=['emb_q', 'input_ids', 'emb_sc', 'emb_zp'], output=['text_embeds'])
        other = types.SimpleNamespace(op_type='Add', input=['text_embeds', 'bias'], output=['out'])
        fake_graph = types.SimpleNamespace(
            node=[gbq, other],
            initializer=[FakeTensor('emb_q', q_arr), FakeTensor('emb_sc', sc_arr), FakeTensor('emb_zp', zp_arr), FakeTensor('bias', np.zeros(4, np.float32))],
            input=[],
        )
        fake_model = types.SimpleNamespace(graph=fake_graph)
        saved = {}

        fake_onnx = types.ModuleType('onnx')
        fake_onnx.TensorProto = types.SimpleNamespace(FLOAT=1)
        fake_onnx.helper = types.SimpleNamespace(make_tensor_value_info=lambda name, dt, shape: (name, dt, shape))
        fake_onnx.numpy_helper = types.SimpleNamespace(to_array=lambda t: t.arr)
        fake_onnx.load = lambda path: fake_model
        fake_onnx.save_model = lambda m, path, **kw: saved.update({'model': m, 'path': path, 'kw': kw})

        tmp = tempfile.mkdtemp(prefix='jc-split-')
        try:
            with mock.patch.dict(sys.modules, {'onnx': fake_onnx}):
                meta = split_mod.split(tmp, tmp, check=False, log=lambda m: None)
            self.assertEqual(meta['rows'], rows)
            self.assertEqual(meta['input'], 'text_embeds')
            self.assertEqual([n.op_type for n in fake_graph.node], ['Add'])
            self.assertEqual([t.name for t in fake_graph.initializer], ['bias'])
            self.assertEqual(fake_graph.input, [('text_embeds', 1, ['batch_size', 'sequence_length', 512])])
            with open(os.path.join(tmp, 'embed_meta.json'), encoding='utf-8') as fh:
                self.assertEqual(json.load(fh), meta)
            q_out = np.fromfile(os.path.join(tmp, 'embed_q4.bin'), dtype=np.uint8).reshape(rows, -1)
            sc_out = np.fromfile(os.path.join(tmp, 'embed_scales.bin'), dtype=np.float16).reshape(rows, -1)
            zp_out = np.fromfile(os.path.join(tmp, 'embed_zp.bin'), dtype=np.uint8).reshape(rows, -1)
            dq = split_mod.dequant(q_out, sc_out, zp_out, np.array([2]))
            self.assertEqual(float(dq[0, 0]), 0.0)   # (1 - 1) * 1.5
            self.assertEqual(float(dq[0, 1]), 1.5)   # (2 - 1) * 1.5
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == '__main__':
    unittest.main()
