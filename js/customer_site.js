const CUSTOMER_SITES = {
    qiqi: {
        api: 'https://www.qiqidys.com/api.php/provide/vod',
        name: '七七资源',
    },
    gay: {
        name: "gay资源",
        api: "https://gayapi.com/api.php/provide/vod",
        adult: true
    },
    baiwan: {
        name: "百万资源",
        api: "https://api.bwzyz.com/api.php/provide/vod",
        isAdult: true
    },
    caoliu: {
        name: "草榴资源",
        api: "https://www.caoliuzyw.com/api.php/prodao/vod",
        adult: true
    },
    ziyuan115: {
        name: "115资源",
        api: "https://155api.com/api.php/provide/vod",
        adult: true
    },
    shenlin: {
        name: "森林资源",
        api: "https://slapibf.com/api.php/provide/vod",
        adult: true
    }
};

// 调用全局方法合并
if (window.extendAPISites) {
    window.extendAPISites(CUSTOMER_SITES);
} else {
    console.error("错误：请先加载 config.js！");
}
