// ホーム画面のアイコン（PNG）を、sprites.js のドット絵からコードで作る。画像ファイルはリポジトリに置かない。
// サーバーが起動するときに1回だけ作り、配るファイルと同じように使い回す。外部のライブラリは使わず、node:zlib だけで書く
import zlib from 'node:zlib';
import { PALETTE, SPRITES } from './sprites.js';

// アイコンに描くキャラと、地の色（壁の色）。地は透明にしない（iPhone のホーム画面や、丸く切り抜く端末で黒く見えないように）
const ICON_SPRITE = 'テレ吉';
const BACKGROUND = PALETTE.e;

// '#RRGGBB' を [r, g, b] にする
const rgbOf = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

// PNG の部品（チャンク）を1つ作る。長さ・種類・中身・CRC の順に並べる
function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}

// 絵の中心から、いちばん遠い絵のドットの角までの距離（ドット単位）
function farthestDot(sprite) {
  const cx = sprite.w / 2;
  const cy = sprite.h / 2;
  let far = 0;
  sprite.rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x++) {
      if (row[x] === '.') continue;
      const dx = Math.max(Math.abs(x - cx), Math.abs(x + 1 - cx));
      const dy = Math.max(Math.abs(y - cy), Math.abs(y + 1 - cy));
      far = Math.max(far, Math.hypot(dx, dy));
    }
  });
  return far;
}

// size × size の正方形のアイコンを作る。キャラは整数倍で拡大し（ドットをにじませない）、真ん中に置く。
// 端末によってはアイコンを丸く切り抜くので、絵のドットが、中央の直径8割の円（安全な範囲）に収まる倍率にする
export function iconPng(size) {
  const sprite = SPRITES[ICON_SPRITE];
  const scale = Math.max(1, Math.floor((size * 0.4) / farthestDot(sprite)));
  const left = Math.floor((size - sprite.w * scale) / 2);
  const top = Math.floor((size - sprite.h * scale) / 2);
  const bg = rgbOf(BACKGROUND);
  // 1行は「フィルタの種類（0 = なし）」の1バイトと、横の画素ぶんの RGB（3バイトずつ）
  const stride = 1 + size * 3;
  const raw = Buffer.alloc(stride * size);
  for (let y = 0; y < size; y++) {
    raw[y * stride] = 0;
    for (let x = 0; x < size; x++) {
      const sx = Math.floor((x - left) / scale);
      const sy = Math.floor((y - top) / scale);
      const key = x >= left && y >= top && sx < sprite.w && sy < sprite.h ? sprite.rows[sy][sx] : '.';
      const color = key !== '.' && PALETTE[key] ? rgbOf(PALETTE[key]) : bg;
      color.forEach((v, i) => {
        raw[y * stride + 1 + x * 3 + i] = v;
      });
    }
  }
  // IHDR: 幅・高さ・色の深さ8・色の種類2（RGB）・圧縮0・フィルタ0・インターレースなし
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
