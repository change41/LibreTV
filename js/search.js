function tryParseSearchJson(rawText) {
    if (typeof rawText !== 'string') return null;
    const trimmed = rawText.trim().replace(/^\uFEFF/, '');
    if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) {
        return null;
    }
    try {
        return JSON.parse(trimmed);
    } catch {
        return null;
    }
}

function normalizeSearchMatchText(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/[\s·•:：\-_.,，。!！?？()（）【】[\]《》'"`]/g, '');
}

function filterCatalogDumpItems(items, query) {
    const normQuery = normalizeSearchMatchText(query);
    if (!normQuery) return items;
    return items.filter((item) => {
        const normName = normalizeSearchMatchText(item?.vod_name);
        const normSub = normalizeSearchMatchText(item?.vod_sub);
        return (
            (normName && (normName.includes(normQuery) || (normName.length >= 2 && normQuery.includes(normName)))) ||
            (normSub && normSub.includes(normQuery))
        );
    });
}

async function searchByAPIAndKeyWord(apiId, query, options = {}) {
    try {
        let apiUrl, apiName, apiBaseUrl, customApiUrl;

        // 处理自定义API
        if (apiId.startsWith('custom_')) {
            const customIndex = apiId.replace('custom_', '');
            const customApi = getCustomApiInfo(customIndex);
            if (!customApi) return [];

            apiBaseUrl = customApi.url;
            customApiUrl = customApi.url;
            apiUrl = apiBaseUrl + API_CONFIG.search.path + encodeURIComponent(query);
            apiName = customApi.name;
        } else {
            // 内置API
            if (!API_SITES[apiId]) return [];
            apiBaseUrl = API_SITES[apiId].api;
            apiUrl = apiBaseUrl + API_CONFIG.search.path + encodeURIComponent(query);
            apiName = API_SITES[apiId].name;
        }

        const requestHeaders = {
            ...(API_CONFIG.search.headers || {}),
            'X-LibreTV-Soft-Error': '1',
        };

        // 添加超时处理
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 12000);

        // 添加鉴权参数到代理URL
        const proxiedUrl = await window.ProxyAuth?.addAuthToProxyUrl
            ? await window.ProxyAuth.addAuthToProxyUrl(PROXY_URL + encodeURIComponent(apiUrl))
            : PROXY_URL + encodeURIComponent(apiUrl);

        let response;
        try {
            response = await fetch(proxiedUrl, {
                headers: requestHeaders,
                signal: controller.signal
            });
        } finally {
            clearTimeout(timeoutId);
        }

        if (!response.ok) {
            return [];
        }

        const rawText = await response.text();
        const data = tryParseSearchJson(rawText);

        if (!data || data._proxyError || !Array.isArray(data.list) || data.list.length === 0) {
            return [];
        }

        const pageCount = Math.max(1, Number(data.pagecount) || 1);
        // 部分采集源忽略 wd= 参数直接返回全库（例如上千页），避免触发分页雪崩并做本地关键词过滤
        const isUnfilteredCatalogDump = pageCount > 100;
        const firstPageRawList = isUnfilteredCatalogDump
            ? filterCatalogDumpItems(data.list, query)
            : data.list;

        if (firstPageRawList.length === 0) {
            return [];
        }

        // 处理第一页结果
        const results = firstPageRawList.map(item => ({
            ...item,
            source_name: apiName,
            source_code: apiId,
            api_url: customApiUrl
        }));

        const maxPagesLimit = Number.isFinite(Number(options?.maxPages))
            ? Math.max(1, Math.floor(Number(options.maxPages)))
            : Math.min(API_CONFIG.search.maxPages || 5, 5);

        // 确定需要获取的额外页数
        const pagesToFetch = isUnfilteredCatalogDump
            ? 0
            : Math.min(pageCount - 1, maxPagesLimit - 1);

        // 如果有额外页数，获取更多页的结果
        if (pagesToFetch > 0) {
            const additionalPagePromises = [];

            for (let page = 2; page <= pagesToFetch + 1; page++) {
                // 构建分页URL
                const pageUrl = apiBaseUrl + API_CONFIG.search.pagePath
                    .replace('{query}', encodeURIComponent(query))
                    .replace('{page}', page);

                // 创建获取额外页的Promise
                const pagePromise = (async () => {
                    const pageController = new AbortController();
                    const pageTimeoutId = setTimeout(() => pageController.abort(), 12000);
                    try {
                        // 添加鉴权参数到代理URL
                        const proxiedPageUrl = await window.ProxyAuth?.addAuthToProxyUrl
                            ? await window.ProxyAuth.addAuthToProxyUrl(PROXY_URL + encodeURIComponent(pageUrl))
                            : PROXY_URL + encodeURIComponent(pageUrl);

                        const pageResponse = await fetch(proxiedPageUrl, {
                            headers: requestHeaders,
                            signal: pageController.signal
                        });

                        if (!pageResponse.ok) return [];

                        const pageRawText = await pageResponse.text();
                        const pageData = tryParseSearchJson(pageRawText);

                        if (!pageData || pageData._proxyError || !Array.isArray(pageData.list)) return [];

                        // 处理当前页结果
                        return pageData.list.map(item => ({
                            ...item,
                            source_name: apiName,
                            source_code: apiId,
                            api_url: customApiUrl
                        }));
                    } catch {
                        return [];
                    } finally {
                        clearTimeout(pageTimeoutId);
                    }
                })();

                additionalPagePromises.push(pagePromise);
            }

            // 等待所有额外页的结果
            const additionalResults = await Promise.all(additionalPagePromises);

            // 合并所有页的结果
            additionalResults.forEach(pageResults => {
                if (pageResults.length > 0) {
                    results.push(...pageResults);
                }
            });
        }

        return results;
    } catch {
        return [];
    }
}