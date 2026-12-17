/**
 * 台灣銀行清單（含本國商業銀行、專業銀行、純網銀、中華郵政；不含信用合作社與農漁會信用部）
 */
export const TAIWAN_BANKS = [
  { code: '004', name: '臺灣銀行', shortName: '台銀', aliases: ['台灣銀行', 'BOT'] },
  { code: '005', name: '臺灣土地銀行', shortName: '土銀', aliases: ['土地銀行', '台灣土地銀行'] },
  { code: '006', name: '合作金庫商業銀行', shortName: '合庫', aliases: ['合作金庫', '合庫銀'] },
  { code: '007', name: '第一商業銀行', shortName: '一銀', aliases: ['第一銀行', 'iLEO'] },
  { code: '008', name: '華南商業銀行', shortName: '華銀', aliases: ['華南銀行', 'SnY'] },
  { code: '009', name: '彰化商業銀行', shortName: '彰銀', aliases: ['彰化銀行', 'e財寶'] },
  { code: '011', name: '上海商業儲蓄銀行', shortName: '上海銀', aliases: ['上海商銀', 'Cloud Bank'] },
  { code: '012', name: '台北富邦商業銀行', shortName: '富邦', aliases: ['北富銀', '富邦銀行', '台北富邦'] },
  { code: '013', name: '國泰世華商業銀行', shortName: '國泰世華', aliases: ['國泰', 'CUBE'] },
  { code: '015', name: '中國輸出入銀行', shortName: '輸銀', aliases: ['輸出入銀行'] },
  { code: '016', name: '高雄銀行', shortName: '高雄銀', aliases: ['高雄銀行'] },
  { code: '017', name: '兆豐國際商業銀行', shortName: '兆豐', aliases: ['兆豐銀行', 'Mega'] },
  { code: '018', name: '全國農業金庫', shortName: '農金', aliases: ['農業金庫'] },
  { code: '021', name: '花旗（台灣）商業銀行', shortName: '花旗', aliases: ['花旗銀行', 'Citibank'] },
  { code: '048', name: '王道商業銀行', shortName: '王道', aliases: ['王道銀行', 'O-Bank'] },
  { code: '050', name: '臺灣中小企業銀行', shortName: '台企銀', aliases: ['台灣企銀', '台灣中小企銀', 'Hokii'] },
  { code: '052', name: '渣打國際商業銀行', shortName: '渣打', aliases: ['渣打銀行', 'Standard Chartered'] },
  { code: '053', name: '台中商業銀行', shortName: '台中銀', aliases: ['台中銀行'] },
  { code: '054', name: '京城商業銀行', shortName: '京城銀', aliases: ['京城銀行'] },
  { code: '081', name: '滙豐（台灣）商業銀行', shortName: '匯豐', aliases: ['滙豐銀行', '匯豐銀行', 'HSBC'] },
  { code: '101', name: '瑞興商業銀行', shortName: '瑞興銀', aliases: ['瑞興銀行'] },
  { code: '102', name: '華泰商業銀行', shortName: '華泰銀', aliases: ['華泰銀行'] },
  { code: '103', name: '臺灣新光商業銀行', shortName: '新光銀', aliases: ['新光銀行', '台灣新光銀行', 'OU'] },
  { code: '108', name: '陽信商業銀行', shortName: '陽信', aliases: ['陽信銀行'] },
  { code: '118', name: '板信商業銀行', shortName: '板信', aliases: ['板信銀行'] },
  { code: '147', name: '三信商業銀行', shortName: '三信', aliases: ['三信銀行'] },
  { code: '700', name: '中華郵政', shortName: '郵局', aliases: ['郵政', 'Post'] },
  { code: '803', name: '聯邦商業銀行', shortName: '聯邦', aliases: ['聯邦銀行', 'New New Bank'] },
  { code: '805', name: '遠東國際商業銀行', shortName: '遠東', aliases: ['遠銀', '遠東銀行', 'Bankee'] },
  { code: '806', name: '元大商業銀行', shortName: '元大', aliases: ['元大銀行'] },
  { code: '807', name: '永豐商業銀行', shortName: '永豐', aliases: ['永豐銀行', 'DAWHO', '大戶'] },
  { code: '808', name: '玉山商業銀行', shortName: '玉山', aliases: ['玉山銀行', 'E.SUN'] },
  { code: '809', name: '凱基商業銀行', shortName: '凱基', aliases: ['凱基銀行', 'KGI'] },
  { code: '810', name: '星展（台灣）商業銀行', shortName: '星展', aliases: ['星展銀行', 'DBS'] },
  { code: '812', name: '台新國際商業銀行', shortName: '台新', aliases: ['台新銀行', 'Richart'] },
  { code: '816', name: '安泰商業銀行', shortName: '安泰', aliases: ['安泰銀行'] },
  { code: '822', name: '中國信託商業銀行', shortName: '中信', aliases: ['中國信託', '中信銀', 'CTBC'] },
  { code: '823', name: '將來商業銀行', shortName: '將來銀行', aliases: ['將來', 'NEXT Bank', '純網銀'] },
  { code: '824', name: '連線商業銀行', shortName: 'LINE Bank', aliases: ['LINE', '連線銀行', '純網銀'] },
  { code: '826', name: '樂天國際商業銀行', shortName: '樂天銀行', aliases: ['樂天', 'Rakuten', '純網銀'] },
];

function normalizeText(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/臺/g, '台');
}

/**
 * 依代碼、銀行全名、簡稱或別名進行關鍵字篩選（「台」與「臺」自動互通）
 */
export function filterBanks(keyword, banks = TAIWAN_BANKS) {
  const q = normalizeText(keyword);
  if (!q) return banks;

  return banks.filter((b) => {
    if (b.code.includes(q)) return true;
    if (normalizeText(b.name).includes(q)) return true;
    if (normalizeText(b.shortName).includes(q)) return true;
    if (Array.isArray(b.aliases) && b.aliases.some((a) => normalizeText(a).includes(q))) {
      return true;
    }
    return false;
  });
}

export function findBankByCode(code) {
  return TAIWAN_BANKS.find((b) => b.code === code) || null;
}
