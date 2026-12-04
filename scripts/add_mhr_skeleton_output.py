"""
Make mhr-body-skel.onnx: Meta's MHR body model (mhr-body.onnx) with the skeleton's 127 joint positions as an extra
output "skeleton_joints" [batch, 127, 3] (same frame and units as joints_3d). Nothing else changes: joints_3d and
vertices are bit-identical. The lifting/carrying analyzer (docs/lift) uses the spine joints
(1 pelvis, 34-37 spine0-3, 110 neck) for the segmented trunk.

    pip install onnx onnxruntime numpy
    python scripts/add_mhr_skeleton_output.py mhr-body.onnx mhr-body-skel.onnx
"""
import sys

import numpy as np
import onnx
import onnxruntime as ort
from onnx import TensorProto, helper

# The tensor that the 70-keypoint regressor (a [70, 127] MatMul) reads: global joint positions of the skeleton.
SKELETON_TENSOR = "/Mul_216_output_0"


def main(src, dst):
    m = onnx.load(src)
    m.graph.node.append(helper.make_node("Identity", [SKELETON_TENSOR], ["skeleton_joints"], name="skeleton_joints_out"))
    m.graph.output.append(helper.make_tensor_value_info("skeleton_joints", TensorProto.FLOAT, ["batch", 127, 3]))
    onnx.checker.check_model(m)
    onnx.save(m, dst)

    rng = np.random.default_rng(0)
    feeds = {"mhr_params": (rng.standard_normal((2, 204)) * 0.2).astype(np.float32),
             "shape_params": (rng.standard_normal((2, 45)) * 0.5).astype(np.float32)}
    a = ort.InferenceSession(dst).run(None, feeds)
    b = ort.InferenceSession(src).run(None, feeds)
    assert a[2].shape == (2, 127, 3)
    assert np.abs(a[0] - b[0]).max() == 0 and np.abs(a[1] - b[1]).max() == 0
    print("ok:", dst)


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
