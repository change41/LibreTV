const CUSTOMER_SITES = {
    // qiqi: {
    //     api: 'https://www.qiqidys.com/api.php/provide/vod',
    //     name: '七七资源',
    // },
    maotai: {
        name: "茅台资源",
        api: "https://caiji.maotaizy.cc/api.php/provide/vod"
    },
    baiwan: {
        name: "百万资源",
        api: "https://api.bwzyz.com/api.php/provide/vod",
        adult: true
    },
    ziyuan115: {
        name: "115资源",
        api: "https://155api.com/api.php/provide/vod",
        adult: true
    },
    shenlin: {
        name: "森林资源",
        api: "http://slapibf.com/api.php/provide/vod",
        adult: true
    }
};

// 调用全局方法合并
if (window.extendAPISites) {
    window.extendAPISites(CUSTOMER_SITES);
} else {
    console.error("错误：请先加载 config.js！");
}
