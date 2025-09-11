const CUSTOMER_SITES = {
    qiqi: {
        api: 'https://www.qiqidys.com/api.php/provide/vod',
        name: '七七资源',
    },
    gay: {
        "name": "gay资源",
        "url": "https://gayapi.com/api.php/provide/vod",
        "detail": "",
        "isAdult": true
    },
    baiwan: {
        "name": "百万资源",
        "url": "https://api.bwzyz.com/api.php/provide/vod",
        "detail": "",
        "isAdult": true
    },
    caoliu: {
        "name": "草榴资源",
        "url": "https://www.caoliuzyw.com/api.php/prodao/vod",
        "detail": "",
        "isAdult": true
    },
    ziyuan115: {
        "name": "115资源",
        "url": "https://155api.com/api.php/provide/vod",
        "detail": "",
        "isAdult": true
    },
    shenlin: {
        "name": "森林资源",
        "url": "https://slapibf.com/api.php/provide/vod",
        "detail": "",
        "isAdult": true
    }
};

// 调用全局方法合并
if (window.extendAPISites) {
    window.extendAPISites(CUSTOMER_SITES);
} else {
    console.error("错误：请先加载 config.js！");
}
