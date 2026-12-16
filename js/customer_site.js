// 扩展资源站已统一迁至独立配置文件 sources.example.json 与管理后台「数据源管理」
// 此处保留空对象以兼容现有脚本引用
const CUSTOMER_SITES = {};

if (window.extendAPISites && Object.keys(CUSTOMER_SITES).length > 0) {
    window.extendAPISites(CUSTOMER_SITES);
}
