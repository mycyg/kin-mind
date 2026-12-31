/* Towns one can choose by name, for whoever has no phone that says where they are. */
export interface City {
  readonly name: string
  /** How else one might look for it. */
  readonly also: string
  readonly lat: number
  readonly lon: number
  readonly tz: string
}
const CHINA = 'Asia/Shanghai'
const city = (name: string, also: string, lat: number, lon: number, tz: string): City => ({ name, also, lat, lon, tz })

export const CITIES: readonly { readonly part: string; readonly cities: readonly City[] }[] = [
  {
    part: '中国', cities: [
      city('北京', 'beijing', 39.9, 116.41, CHINA), city('上海', 'shanghai', 31.23, 121.47, CHINA), city('广州', 'guangzhou canton', 23.13, 113.26, CHINA),
      city('深圳', 'shenzhen', 22.54, 114.06, CHINA), city('杭州', 'hangzhou', 30.27, 120.16, CHINA), city('南京', 'nanjing', 32.06, 118.8, CHINA),
      city('苏州', 'suzhou', 31.3, 120.59, CHINA), city('成都', 'chengdu', 30.57, 104.07, CHINA), city('重庆', 'chongqing', 29.56, 106.55, CHINA),
      city('武汉', 'wuhan', 30.59, 114.31, CHINA), city('长沙', 'changsha', 28.23, 112.94, CHINA), city('西安', 'xian', 34.34, 108.94, CHINA),
      city('天津', 'tianjin', 39.08, 117.2, CHINA), city('青岛', 'qingdao', 36.07, 120.38, CHINA), city('厦门', 'xiamen amoy', 24.48, 118.09, CHINA),
      city('昆明', 'kunming', 25.04, 102.71, CHINA), city('大理', 'dali', 25.61, 100.27, CHINA), city('哈尔滨', 'haerbin harbin', 45.8, 126.53, CHINA),
      city('沈阳', 'shenyang', 41.8, 123.43, CHINA), city('乌鲁木齐', 'wulumuqi urumqi', 43.83, 87.62, CHINA), city('拉萨', 'lasa lhasa', 29.65, 91.14, CHINA),
      city('香港', 'xianggang hong kong', 22.32, 114.17, 'Asia/Hong_Kong'), city('澳门', 'aomen macau', 22.2, 113.54, 'Asia/Macau'), city('台北', 'taibei taipei', 25.03, 121.57, 'Asia/Taipei'),
    ],
  },
  {
    part: '亚洲', cities: [
      city('东京', 'dongjing tokyo', 35.68, 139.69, 'Asia/Tokyo'), city('京都', 'jingdu kyoto', 35.01, 135.77, 'Asia/Tokyo'), city('大阪', 'daban osaka', 34.69, 135.5, 'Asia/Tokyo'),
      city('札幌', 'zhahuang sapporo', 43.06, 141.35, 'Asia/Tokyo'), city('首尔', 'shouer seoul', 37.57, 126.98, 'Asia/Seoul'), city('新加坡', 'xinjiapo singapore', 1.35, 103.82, 'Asia/Singapore'),
      city('曼谷', 'mangu bangkok', 13.76, 100.5, 'Asia/Bangkok'), city('吉隆坡', 'jilongpo kuala lumpur', 3.14, 101.69, 'Asia/Kuala_Lumpur'), city('迪拜', 'dibai dubai', 25.2, 55.27, 'Asia/Dubai'),
    ],
  },
  {
    part: '欧洲', cities: [
      city('伦敦', 'lundun london', 51.51, -0.13, 'Europe/London'), city('巴黎', 'bali paris', 48.86, 2.35, 'Europe/Paris'), city('柏林', 'bolin berlin', 52.52, 13.4, 'Europe/Berlin'),
      city('阿姆斯特丹', 'amusitedan amsterdam', 52.37, 4.9, 'Europe/Amsterdam'), city('苏黎世', 'sulishi zurich', 47.38, 8.54, 'Europe/Zurich'), city('米兰', 'milan milano', 45.46, 9.19, 'Europe/Rome'),
      city('里斯本', 'lisiben lisbon', 38.72, -9.14, 'Europe/Lisbon'), city('马德里', 'madeli madrid', 40.42, -3.7, 'Europe/Madrid'), city('斯德哥尔摩', 'sidegeermo stockholm', 59.33, 18.07, 'Europe/Stockholm'),
      city('雷克雅未克', 'leikeyaweike reykjavik', 64.15, -21.94, 'Atlantic/Reykjavik'),
    ],
  },
  {
    part: '美洲', cities: [
      city('纽约', 'niuyue new york', 40.71, -74.01, 'America/New_York'), city('波士顿', 'boshidun boston', 42.36, -71.06, 'America/New_York'), city('多伦多', 'duolunduo toronto', 43.65, -79.38, 'America/Toronto'),
      city('芝加哥', 'zhijiage chicago', 41.88, -87.63, 'America/Chicago'), city('西雅图', 'xiyatu seattle', 47.61, -122.33, 'America/Los_Angeles'), city('旧金山', 'jiujinshan san francisco', 37.77, -122.42, 'America/Los_Angeles'),
      city('洛杉矶', 'luoshanji los angeles', 34.05, -118.24, 'America/Los_Angeles'), city('温哥华', 'wengehua vancouver', 49.28, -123.12, 'America/Vancouver'), city('圣保罗', 'shengbaoluo sao paulo', -23.55, -46.63, 'America/Sao_Paulo'),
    ],
  },
  {
    part: '大洋洲', cities: [
      city('悉尼', 'xini sydney', -33.87, 151.21, 'Australia/Sydney'), city('墨尔本', 'moerben melbourne', -37.81, 144.96, 'Australia/Melbourne'), city('奥克兰', 'aokelan auckland', -36.85, 174.76, 'Pacific/Auckland'),
    ],
  },
]
