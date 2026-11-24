;; Layer 0 of MlpBatch (mlpBatch.ts) in WebAssembly: the sparse-input forward and its gradient, two output columns per f64x2 lane.
;; Twin of MlpBatch.first and backFirst, which stay the reference and the fallback: f64 throughout, multiply then add (no fused multiply-add),
;; and every sum in the same order as the JS (bias, then the nonzero inputs in index order; gradient entries in sample order), so the results are bit-identical.
;; Pointers are byte offsets into the module's memory; idx is u16, vals f32 (the obs values), from and to i32 ranges into idx per sample, the rest f64.
;; Assembled by `node scripts/buildRlWasm.ts` into mlpKernel.generated.ts; tests/typescript/mlpBatch.test.ts checks both.
(module
  (memory (export "mem") 1)

  ;; fastTanh of brain.ts, the same operations in the same order
  (func $tanh (param $x f64) (result f64) (local $x2 f64) (local $r f64)
    (if (f64.ge (local.get $x) (f64.const 4.97)) (then (return (f64.const 1))))
    (if (f64.le (local.get $x) (f64.const -4.97)) (then (return (f64.const -1))))
    (local.set $x2 (f64.mul (local.get $x) (local.get $x)))
    (local.set $r (f64.div
      (f64.mul (local.get $x) (f64.add (f64.const 135135) (f64.mul (local.get $x2) (f64.add (f64.const 17325) (f64.mul (local.get $x2) (f64.add (f64.const 378) (local.get $x2)))))))
      (f64.add (f64.const 135135) (f64.mul (local.get $x2) (f64.add (f64.const 62370) (f64.mul (local.get $x2) (f64.add (f64.const 3150) (f64.mul (f64.const 28) (local.get $x2)))))))))
    (if (f64.gt (local.get $r) (f64.const 1)) (then (return (f64.const 1))))
    (if (f64.lt (local.get $r) (f64.const -1)) (then (return (f64.const -1))))
    (local.get $r))

  ;; dst row s (stride nOut) = bias + sum over the sample's nonzeros of wT[i] * v, for the first count outputs; tanh when hidden.
  ;; wT is the layer's weights transposed ([input][output], stride nOut), so a nonzero input reads one contiguous run.
  (func (export "first") (param $nOut i32) (param $count i32) (param $hidden i32) (param $wT i32) (param $bias i32)
    (param $idx i32) (param $vals i32) (param $from i32) (param $to i32) (param $dst i32) (param $m i32)
    (local $s i32) (local $k i32) (local $k1 i32) (local $row i32) (local $w i32) (local $j i32) (local $stride i32) (local $end i32) (local $pairs i32)
    (local $vs f64) (local $v v128)
    (local.set $stride (i32.shl (local.get $nOut) (i32.const 3)))
    (local.set $end (i32.shl (local.get $count) (i32.const 3)))
    (local.set $pairs (i32.shl (i32.and (local.get $count) (i32.const -2)) (i32.const 3)))
    (block $samplesDone (loop $samples
      (br_if $samplesDone (i32.ge_s (local.get $s) (local.get $m)))
      (local.set $row (i32.add (local.get $dst) (i32.mul (local.get $s) (local.get $stride))))
      (memory.copy (local.get $row) (local.get $bias) (local.get $end))
      (local.set $k (i32.load (i32.add (local.get $from) (i32.shl (local.get $s) (i32.const 2)))))
      (local.set $k1 (i32.load (i32.add (local.get $to) (i32.shl (local.get $s) (i32.const 2)))))
      (block $nzDone (loop $nz
        (br_if $nzDone (i32.ge_s (local.get $k) (local.get $k1)))
        (local.set $w (i32.add (local.get $wT) (i32.mul (i32.load16_u (i32.add (local.get $idx) (i32.shl (local.get $k) (i32.const 1)))) (local.get $stride))))
        (local.set $vs (f64.promote_f32 (f32.load (i32.add (local.get $vals) (i32.shl (local.get $k) (i32.const 2))))))
        (local.set $v (f64x2.splat (local.get $vs)))
        (local.set $j (i32.const 0))
        (block $pairsDone (loop $pair
          (br_if $pairsDone (i32.ge_s (local.get $j) (local.get $pairs)))
          (v128.store (i32.add (local.get $row) (local.get $j))
            (f64x2.add (v128.load (i32.add (local.get $row) (local.get $j))) (f64x2.mul (v128.load (i32.add (local.get $w) (local.get $j))) (local.get $v))))
          (local.set $j (i32.add (local.get $j) (i32.const 16)))
          (br $pair)))
        (if (i32.lt_s (local.get $j) (local.get $end)) (then
          (f64.store (i32.add (local.get $row) (local.get $j))
            (f64.add (f64.load (i32.add (local.get $row) (local.get $j))) (f64.mul (f64.load (i32.add (local.get $w) (local.get $j))) (local.get $vs))))))
        (local.set $k (i32.add (local.get $k) (i32.const 1)))
        (br $nz)))
      (if (local.get $hidden) (then
        (local.set $j (i32.const 0))
        (block $tanhDone (loop $tanhLoop
          (br_if $tanhDone (i32.ge_s (local.get $j) (local.get $end)))
          (f64.store (i32.add (local.get $row) (local.get $j)) (call $tanh (f64.load (i32.add (local.get $row) (local.get $j)))))
          (local.set $j (i32.add (local.get $j) (i32.const 8)))
          (br $tanhLoop)))))
      (local.set $s (i32.add (local.get $s) (i32.const 1)))
      (br $samples)))
  )

  ;; Per sample in order: gb[j] += d[j], then for each nonzero input i (value v) wt[i][j] += d[j] * v, for the first rows outputs (d rows of stride nOut).
  (func (export "backFirst") (param $nOut i32) (param $rows i32) (param $wt i32) (param $gb i32)
    (param $d i32) (param $idx i32) (param $vals i32) (param $from i32) (param $to i32) (param $m i32)
    (local $s i32) (local $k i32) (local $k1 i32) (local $row i32) (local $w i32) (local $j i32) (local $stride i32) (local $end i32) (local $pairs i32)
    (local $vs f64) (local $v v128)
    (local.set $stride (i32.shl (local.get $nOut) (i32.const 3)))
    (local.set $end (i32.shl (local.get $rows) (i32.const 3)))
    (local.set $pairs (i32.shl (i32.and (local.get $rows) (i32.const -2)) (i32.const 3)))
    (block $samplesDone (loop $samples
      (br_if $samplesDone (i32.ge_s (local.get $s) (local.get $m)))
      (local.set $row (i32.add (local.get $d) (i32.mul (local.get $s) (local.get $stride))))
      (local.set $j (i32.const 0))
      (block $biasDone (loop $biasLoop
        (br_if $biasDone (i32.ge_s (local.get $j) (local.get $pairs)))
        (v128.store (i32.add (local.get $gb) (local.get $j)) (f64x2.add (v128.load (i32.add (local.get $gb) (local.get $j))) (v128.load (i32.add (local.get $row) (local.get $j)))))
        (local.set $j (i32.add (local.get $j) (i32.const 16)))
        (br $biasLoop)))
      (if (i32.lt_s (local.get $j) (local.get $end)) (then
        (f64.store (i32.add (local.get $gb) (local.get $j)) (f64.add (f64.load (i32.add (local.get $gb) (local.get $j))) (f64.load (i32.add (local.get $row) (local.get $j)))))))
      (local.set $k (i32.load (i32.add (local.get $from) (i32.shl (local.get $s) (i32.const 2)))))
      (local.set $k1 (i32.load (i32.add (local.get $to) (i32.shl (local.get $s) (i32.const 2)))))
      (block $nzDone (loop $nz
        (br_if $nzDone (i32.ge_s (local.get $k) (local.get $k1)))
        (local.set $w (i32.add (local.get $wt) (i32.mul (i32.load16_u (i32.add (local.get $idx) (i32.shl (local.get $k) (i32.const 1)))) (local.get $stride))))
        (local.set $vs (f64.promote_f32 (f32.load (i32.add (local.get $vals) (i32.shl (local.get $k) (i32.const 2))))))
        (local.set $v (f64x2.splat (local.get $vs)))
        (local.set $j (i32.const 0))
        (block $pairsDone (loop $pair
          (br_if $pairsDone (i32.ge_s (local.get $j) (local.get $pairs)))
          (v128.store (i32.add (local.get $w) (local.get $j))
            (f64x2.add (v128.load (i32.add (local.get $w) (local.get $j))) (f64x2.mul (v128.load (i32.add (local.get $row) (local.get $j))) (local.get $v))))
          (local.set $j (i32.add (local.get $j) (i32.const 16)))
          (br $pair)))
        (if (i32.lt_s (local.get $j) (local.get $end)) (then
          (f64.store (i32.add (local.get $w) (local.get $j))
            (f64.add (f64.load (i32.add (local.get $w) (local.get $j))) (f64.mul (f64.load (i32.add (local.get $row) (local.get $j))) (local.get $vs))))))
        (local.set $k (i32.add (local.get $k) (i32.const 1)))
        (br $nz)))
      (local.set $s (i32.add (local.get $s) (i32.const 1)))
      (br $samples)))
  )
)
