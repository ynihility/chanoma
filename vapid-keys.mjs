// 通知（Web Push）に使う VAPID の鍵の組を作って、画面に出す。自分の手元のウィンドウで1回だけ実行する。
// 出た値は、置き場所（Render など）の環境変数に貼る。リポジトリのファイルには書かない。
// 実行: node vapid-keys.mjs
import { generateVapidKeys } from './push.mjs';

const { publicKey, privateKey } = generateVapidKeys();
console.log(`CHANOMA_VAPID_PUBLIC=${publicKey}`);
console.log(`CHANOMA_VAPID_PRIVATE=${privateKey}`);
console.log('CHANOMA_VAPID_SUBJECT は、自分で決めて入れてください（例: mailto:自分のメールアドレス）。');
console.log('CHANOMA_VAPID_PRIVATE は秘密の鍵です。人に見せず、ファイルにも保存しないでください。');
