;; MlpBatch (mlpBatch.ts) in WebAssembly: the sparse-input layer 0 and the dense layers, forward and gradient, two columns per f64x2 lane.
;; Twin of MlpBatch.first, backFirst, dense and backDense, which stay the reference and the fallback: f64 throughout, multiply then add (no fused multiply-add),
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
  ;; wT is the layer's weights transposed ([input][output], stride nOut), so a nonzero input reads one contiguous run. The outputs go in tiles
  ;; of 8, 4 and 2 held in registers while the nonzeros are walked (walk n bytes: n lane pairs from output byte offset j), an odd last one alone.
  {{def walk n bytes}}
        {{for q @n}}(local.set $a@q (v128.load offset=@o (i32.add (local.get $bias) (local.get $j)))){{end}}
        (local.set $k (local.get $k0))
        (block $nzDone@n (loop $nz@n
          (br_if $nzDone@n (i32.ge_s (local.get $k) (local.get $k1)))
          (local.set $w (i32.add (i32.add (local.get $wT) (local.get $j)) (i32.mul (i32.load16_u (i32.add (local.get $idx) (i32.shl (local.get $k) (i32.const 1)))) (local.get $stride))))
          (local.set $v (f64x2.splat (f64.promote_f32 (f32.load (i32.add (local.get $vals) (i32.shl (local.get $k) (i32.const 2)))))))
          {{for q @n}}(local.set $a@q (f64x2.add (local.get $a@q) (f64x2.mul (v128.load offset=@o (local.get $w)) (local.get $v)))){{end}}
          (local.set $k (i32.add (local.get $k) (i32.const 1)))
          (br $nz@n)))
        {{for q @n}}(v128.store offset=@o (i32.add (local.get $row) (local.get $j)) (local.get $a@q)){{end}}
        (local.set $j (i32.add (local.get $j) (i32.const @bytes)))
  {{end}}
  (func (export "first") (param $nOut i32) (param $count i32) (param $hidden i32) (param $wT i32) (param $bias i32)
    (param $idx i32) (param $vals i32) (param $from i32) (param $to i32) (param $dst i32) (param $m i32)
    (local $s i32) (local $k i32) (local $k0 i32) (local $k1 i32) (local $row i32) (local $w i32) (local $j i32) (local $stride i32) (local $end i32) (local $pairs i32)
    (local $sum f64) (local $v v128) (local $a0 v128) (local $a1 v128) (local $a2 v128) (local $a3 v128)
    (local.set $stride (i32.shl (local.get $nOut) (i32.const 3)))
    (local.set $end (i32.shl (local.get $count) (i32.const 3)))
    (local.set $pairs (i32.shl (i32.and (local.get $count) (i32.const -2)) (i32.const 3)))
    (block $samplesDone (loop $samples
      (br_if $samplesDone (i32.ge_s (local.get $s) (local.get $m)))
      (local.set $row (i32.add (local.get $dst) (i32.mul (local.get $s) (local.get $stride))))
      (local.set $k0 (i32.load (i32.add (local.get $from) (i32.shl (local.get $s) (i32.const 2)))))
      (local.set $k1 (i32.load (i32.add (local.get $to) (i32.shl (local.get $s) (i32.const 2)))))
      (local.set $j (i32.const 0))
      (block $t4Done (loop $t4
        (br_if $t4Done (i32.gt_s (i32.add (local.get $j) (i32.const 64)) (local.get $pairs)))
        {{walk 4 64}}
        (br $t4)))
      (if (i32.le_s (i32.add (local.get $j) (i32.const 32)) (local.get $pairs)) (then
        {{walk 2 32}}))
      (if (i32.le_s (i32.add (local.get $j) (i32.const 16)) (local.get $pairs)) (then
        {{walk 1 16}}))
      (if (i32.lt_s (local.get $j) (local.get $end)) (then
        (local.set $sum (f64.load (i32.add (local.get $bias) (local.get $j))))
        (local.set $k (local.get $k0))
        (block $oddDone (loop $odd
          (br_if $oddDone (i32.ge_s (local.get $k) (local.get $k1)))
          (local.set $sum (f64.add (local.get $sum) (f64.mul
            (f64.load (i32.add (i32.add (local.get $wT) (local.get $j)) (i32.mul (i32.load16_u (i32.add (local.get $idx) (i32.shl (local.get $k) (i32.const 1)))) (local.get $stride))))
            (f64.promote_f32 (f32.load (i32.add (local.get $vals) (i32.shl (local.get $k) (i32.const 2))))))))
          (local.set $k (i32.add (local.get $k) (i32.const 1)))
          (br $odd)))
        (f64.store (i32.add (local.get $row) (local.get $j)) (local.get $sum))))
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
  ;; Dense layer: dst row s = bias + sum over i of wT[i] * x[s][i] (i ascending), two outputs per lane; tanh when hidden. wT is [input][output] with the
  ;; output count padded to even (cp) and zero pads, so an odd last output is computed in lane 0 and only that lane is stored.
  (func (export "dense") (param $nIn i32) (param $nOut i32) (param $count i32) (param $hidden i32) (param $wT i32) (param $bias i32)
    (param $x i32) (param $dst i32) (param $m i32)
    (local $s i32) (local $i i32) (local $j i32) (local $cp8 i32) (local $xrow i32) (local $row i32) (local $w i32) (local $acc v128) (local $a f64) (local $b f64)
    (local.set $cp8 (i32.shl (i32.and (i32.add (local.get $count) (i32.const 1)) (i32.const -2)) (i32.const 3)))
    (block $samplesDone (loop $samples
      (br_if $samplesDone (i32.ge_s (local.get $s) (local.get $m)))
      (local.set $xrow (i32.add (local.get $x) (i32.shl (i32.mul (local.get $s) (local.get $nIn)) (i32.const 3))))
      (local.set $row (i32.add (local.get $dst) (i32.shl (i32.mul (local.get $s) (local.get $nOut)) (i32.const 3))))
      (local.set $j (i32.const 0))
      (block $pairsDone (loop $pair
        (br_if $pairsDone (i32.ge_s (local.get $j) (local.get $cp8)))
        (local.set $acc (v128.load (i32.add (local.get $bias) (local.get $j))))
        (local.set $w (i32.add (local.get $wT) (local.get $j)))
        (local.set $i (i32.const 0))
        (block $inDone (loop $in
          (br_if $inDone (i32.ge_s (local.get $i) (local.get $nIn)))
          (local.set $acc (f64x2.add (local.get $acc) (f64x2.mul (v128.load (local.get $w)) (f64x2.splat (f64.load (i32.add (local.get $xrow) (i32.shl (local.get $i) (i32.const 3))))))))
          (local.set $w (i32.add (local.get $w) (local.get $cp8)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $in)))
        (local.set $a (f64x2.extract_lane 0 (local.get $acc)))
        (local.set $b (f64x2.extract_lane 1 (local.get $acc)))
        (if (local.get $hidden) (then
          (local.set $a (call $tanh (local.get $a)))
          (local.set $b (call $tanh (local.get $b)))))
        (f64.store (i32.add (local.get $row) (local.get $j)) (local.get $a))
        (if (i32.lt_s (i32.add (local.get $j) (i32.const 8)) (i32.shl (local.get $count) (i32.const 3))) (then
          (f64.store offset=8 (i32.add (local.get $row) (local.get $j)) (local.get $b))))
        (local.set $j (i32.add (local.get $j) (i32.const 16)))
        (br $pair)))
      (local.set $s (i32.add (local.get $s) (i32.const 1)))
      (br $samples)))
  )

  ;; Backward of a dense layer, per sample in order: gb[j] += d[j]; for each of the first rows outputs j (ascending), g[j][i] += d[j] * x[i] and
  ;; back[i] += d[j] * W[j][i] with back starting at 0; then back[i] *= 1 - x[i] * x[i] (tanh'). W and g are the layer's [output][input] rows,
  ;; d rows have stride nOut, x and back rows stride nIn; two inputs per lane.
  (func (export "backDense") (param $nIn i32) (param $nOut i32) (param $rows i32) (param $W i32) (param $g i32) (param $gb i32)
    (param $d i32) (param $x i32) (param $back i32) (param $m i32)
    (local $s i32) (local $i i32) (local $j i32) (local $in8 i32) (local $pairs i32) (local $rows8 i32) (local $rpairs i32)
    (local $drow i32) (local $xrow i32) (local $brow i32) (local $wrow i32) (local $grow i32) (local $dj f64) (local $D v128) (local $xi v128) (local $xs f64)
    (local.set $in8 (i32.shl (local.get $nIn) (i32.const 3)))
    (local.set $pairs (i32.shl (i32.and (local.get $nIn) (i32.const -2)) (i32.const 3)))
    (local.set $rows8 (i32.shl (local.get $rows) (i32.const 3)))
    (local.set $rpairs (i32.shl (i32.and (local.get $rows) (i32.const -2)) (i32.const 3)))
    (block $samplesDone (loop $samples
      (br_if $samplesDone (i32.ge_s (local.get $s) (local.get $m)))
      (local.set $drow (i32.add (local.get $d) (i32.shl (i32.mul (local.get $s) (local.get $nOut)) (i32.const 3))))
      (local.set $xrow (i32.add (local.get $x) (i32.mul (local.get $s) (local.get $in8))))
      (local.set $brow (i32.add (local.get $back) (i32.mul (local.get $s) (local.get $in8))))
      (memory.fill (local.get $brow) (i32.const 0) (local.get $in8))
      (local.set $j (i32.const 0))
      (block $biasDone (loop $biasLoop
        (br_if $biasDone (i32.ge_s (local.get $j) (local.get $rpairs)))
        (v128.store (i32.add (local.get $gb) (local.get $j)) (f64x2.add (v128.load (i32.add (local.get $gb) (local.get $j))) (v128.load (i32.add (local.get $drow) (local.get $j)))))
        (local.set $j (i32.add (local.get $j) (i32.const 16)))
        (br $biasLoop)))
      (if (i32.lt_s (local.get $j) (local.get $rows8)) (then
        (f64.store (i32.add (local.get $gb) (local.get $j)) (f64.add (f64.load (i32.add (local.get $gb) (local.get $j))) (f64.load (i32.add (local.get $drow) (local.get $j)))))))
      (local.set $j (i32.const 0))
      (block $outDone (loop $out
        (br_if $outDone (i32.ge_s (local.get $j) (local.get $rows)))
        (local.set $dj (f64.load (i32.add (local.get $drow) (i32.shl (local.get $j) (i32.const 3)))))
        (local.set $D (f64x2.splat (local.get $dj)))
        (local.set $wrow (i32.add (local.get $W) (i32.mul (local.get $j) (local.get $in8))))
        (local.set $grow (i32.add (local.get $g) (i32.mul (local.get $j) (local.get $in8))))
        (local.set $i (i32.const 0))
        (block $inDone (loop $in
          (br_if $inDone (i32.ge_s (local.get $i) (local.get $pairs)))
          (v128.store (i32.add (local.get $grow) (local.get $i))
            (f64x2.add (v128.load (i32.add (local.get $grow) (local.get $i))) (f64x2.mul (local.get $D) (v128.load (i32.add (local.get $xrow) (local.get $i))))))
          (v128.store (i32.add (local.get $brow) (local.get $i))
            (f64x2.add (v128.load (i32.add (local.get $brow) (local.get $i))) (f64x2.mul (local.get $D) (v128.load (i32.add (local.get $wrow) (local.get $i))))))
          (local.set $i (i32.add (local.get $i) (i32.const 16)))
          (br $in)))
        (if (i32.lt_s (local.get $i) (local.get $in8)) (then
          (f64.store (i32.add (local.get $grow) (local.get $i))
            (f64.add (f64.load (i32.add (local.get $grow) (local.get $i))) (f64.mul (local.get $dj) (f64.load (i32.add (local.get $xrow) (local.get $i))))))
          (f64.store (i32.add (local.get $brow) (local.get $i))
            (f64.add (f64.load (i32.add (local.get $brow) (local.get $i))) (f64.mul (local.get $dj) (f64.load (i32.add (local.get $wrow) (local.get $i))))))))
        (local.set $j (i32.add (local.get $j) (i32.const 1)))
        (br $out)))
      (local.set $i (i32.const 0))
      (block $tDone (loop $t
        (br_if $tDone (i32.ge_s (local.get $i) (local.get $pairs)))
        (local.set $xi (v128.load (i32.add (local.get $xrow) (local.get $i))))
        (v128.store (i32.add (local.get $brow) (local.get $i))
          (f64x2.mul (v128.load (i32.add (local.get $brow) (local.get $i))) (f64x2.sub (v128.const f64x2 1 1) (f64x2.mul (local.get $xi) (local.get $xi)))))
        (local.set $i (i32.add (local.get $i) (i32.const 16)))
        (br $t)))
      (if (i32.lt_s (local.get $i) (local.get $in8)) (then
        (local.set $xs (f64.load (i32.add (local.get $xrow) (local.get $i))))
        (f64.store (i32.add (local.get $brow) (local.get $i))
          (f64.mul (f64.load (i32.add (local.get $brow) (local.get $i))) (f64.sub (f64.const 1) (f64.mul (local.get $xs) (local.get $xs)))))))
      (local.set $s (i32.add (local.get $s) (i32.const 1)))
      (br $samples)))
  )
)
