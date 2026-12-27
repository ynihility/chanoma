// AI を使わない番組づくり。アプリに入っている決まった言葉だけで、投稿を並べてテレ吉のつなぎの言葉を付ける。
// 外との通信をしないので、費用がかからず、投稿がほかの会社に渡ることもない。
// できた番組は、Claude が作った番組と同じ検査（safe.js の checkNews）に通してから返す
import { CORNERS, NEXT_TOPICS, TODAY_TOPICS, HEADLINES, WISH_DATE_TOPIC, checkNews, isNostalgic, isStamp, reasonFact } from './safe.js';

// どの言葉も、前から順にためす。家族の投稿とたまたま同じ文だと「本文の写し」として検査に落ちるので、言いかえを持っておく
const OPENINGS = [
  'こんばんは、テレ吉です。かぞくニュースの時間です。',
  'テレ吉です。今夜の番組を、はじめます。',
  'ニュースの時間です。',
];
const CLOSINGS = [
  '今夜のかぞくニュースは、ここまでです。おやすみなさい。',
  '今夜の番組は、ここまでです。',
  'テレ吉でした。',
];
const TOPIC_WORDS = {
  ごはん: 'ごはんのお話',
  そら: 'そらのお話',
  したこと: 'したことのお話',
  みつけた: 'みつけたもののお話',
  なにしたい: 'したいことの希望',
  どこ行きたい: '行きたい所の希望',
  なに食べたい: '食べたいものの希望',
  [WISH_DATE_TOPIC]: '会いたい日の希望',
};
// 同じ言い方が続かないように、順番に使う
const LEADS = ['つづいては、', 'つぎは、', 'お待ちかね、', 'さて、'];

function hostLines(post, corner, first, index) {
  const who = post.name || post.who;
  const lead = first ? { ひとこと: 'さいしょは、', むかし: 'むかし話のコーナーです。', つぎ: 'つぎに会う日のコーナーです。' }[corner] : LEADS[index % LEADS.length];
  if (isStamp(post)) return [`${lead}${who}から、${post.stamp}のスタンプです。`, `${post.stamp}のスタンプです。`, `スタンプ${post.stamp}、とどきました。`];
  const what = TOPIC_WORDS[post.topic];
  return [`${lead}${who}から、${what}です。`, `${lead}${what}です。`, 'つづいての投稿です。', 'どうぞ。'];
}

// 同じ人が続きにくいよう、残りが多い人から、前の人と違う人を選んで並べる。同じ人の中では、送った順を守る
function mix(posts) {
  const byWho = new Map();
  for (const p of posts) byWho.set(p.who, [...(byWho.get(p.who) ?? []), p]);
  const out = [];
  while (out.length < posts.length) {
    const rest = [...byWho.values()].filter((l) => l.length > 0);
    const others = rest.filter((l) => l[0].who !== out.at(-1)?.who);
    const pickFrom = (others.length > 0 ? others : rest).reduce((a, b) => (b.length > a.length ? b : a));
    out.push(pickFrom.shift());
  }
  return out;
}

// いちばん件数の多い特集を選ぶ。2件に届くものがなければ「かぞくの一言特集」
function pickFeature(posts) {
  const today = posts.filter((p) => TODAY_TOPICS.includes(p.topic));
  const count = (test) => today.filter(test).length;
  const all = [
    ...TODAY_TOPICS.map((t) => [`${t}特集`, count((p) => p.topic === t)]),
    ...HEADLINES.map((h) => [`${h}特集`, count(h === 'なつかしい' ? isNostalgic : (p) => p.headline === h)]),
    ['つぎに会う日特集', posts.filter((p) => NEXT_TOPICS.includes(p.topic)).length],
  ];
  const best = all.reduce((a, b) => (b[1] > a[1] ? b : a));
  return best[1] >= 2 ? best[0] : 'かぞくの一言特集';
}

// 当てはまるわけのうち、番組らしいものから選ぶ
const REASON_ORDER = [
  '「なつかしい」をえらんだ投稿です', '同じ日に会いたい人がいます', '同じ札をえらんだ人がいます', '同じお題をえらんだ人がいます',
  '同じ見出しをえらんだ人がいます', 'ちがう人が、かわるがわる出ます', 'きょうのことを集めました', 'つぎに会う日の希望を集めました',
];

// posts は cleanPosts を通したもの。成功なら {ok:true, news}、失敗なら {ok:false, reason}
export function makeHouseNews(posts) {
  const cornerOf = (p) => (NEXT_TOPICS.includes(p.topic) ? 'つぎ' : isNostalgic(p) ? 'むかし' : 'ひとこと');
  const plan = CORNERS.map((corner) => ({ corner, posts: mix(posts.filter((p) => cornerOf(p) === corner)) })).filter((c) => c.posts.length > 0);
  const items = plan.flatMap(({ corner, posts: list }) => list.map((post, i) => ({ corner, from: post.id, lines: hostLines(post, corner, i === 0, i) })));
  const lineup = plan.map(({ corner, posts: list }) => ({ corner, reason: REASON_ORDER.find((r) => reasonFact(r, corner, list)) }));
  const feature = pickFeature(posts);
  const openings = [...OPENINGS];
  const closings = [...CLOSINGS];
  // 検査に落ちた文だけを、次の言いかえに替えて、もう一度検査する。言いかえの数だけ回れば必ず終わる
  for (;;) {
    const checked = checkNews({
      by: 'app', feature, lineup, opening: openings[0], closing: closings[0], segments: items.map(({ corner, from, lines }) => ({ corner, from, host: lines[0] })),
    }, posts);
    if (checked.ok) return checked;
    const from = /^host\(([^)]*)\)/.exec(checked.reason)?.[1];
    const lines = checked.reason.startsWith('opening') ? openings : checked.reason.startsWith('closing') ? closings
      : from !== undefined ? items.find((i) => i.from === from)?.lines
        : items.find((i) => i.lines[0].length > 80)?.lines;
    if (!lines || lines.length <= 1) return checked;
    lines.shift();
  }
}
