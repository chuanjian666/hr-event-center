import type { ThemeConfig } from 'antd'

export const theme: ThemeConfig = {
  token: {
    colorPrimary: '#5557df',
    colorInfo: '#5557df',
    colorText: '#202b40',
    colorTextSecondary: '#66758c',
    colorBorder: '#dce1ea',
    borderRadius: 7,
    fontSize: 14,
    controlHeight: 36,
    fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif',
  },
  components: {
    Table: { headerBg: '#f7f8fc', headerColor: '#657186', cellPaddingBlockMD: 13 },
    Drawer: { paddingLG: 24 },
  },
}
