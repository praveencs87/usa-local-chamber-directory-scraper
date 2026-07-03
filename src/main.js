import { armKillSwitch, disarmKillSwitch } from './utils/timeoutManager.js';
import { Actor, log } from 'apify';
import { PlaywrightCrawler } from 'crawlee';

await Actor.init();

try {
    const input = await Actor.getInput();
    const { 
        startUrls = [{url: 'https://business.seattlechamber.com/list/'}], 
        maxLeads = 100,
        proxyConfiguration 
    } = input || {};

    const proxyConfig = await Actor.createProxyConfiguration(proxyConfiguration || { 
        useApifyProxy: true,
        apifyProxyGroups: ['RESIDENTIAL'],
        apifyProxyCountry: 'US'
    });

    log.info(`Searching Chamber of Commerce directories...`);
    await Actor.charge({ eventName: 'apify-actor-start', count: 1 });

    let extractedCount = 0;

    const crawler = new PlaywrightCrawler({
        proxyConfiguration: proxyConfig,
        maxConcurrency: 2,
        navigationTimeoutSecs: 90,
        browserPoolOptions: {
            useFingerprints: true,
        },
        async requestHandler({ page, request, log, enqueueLinks }) {
            log.info(`Parsing directory page: ${request.url}`);
            
            // Wait for common container classes used by ChamberMaster, GrowthZone, MemberClicks, etc.
            await page.waitForSelector('.ListingResults_All_CONTAINER, .gz-list-card, .mn-listing, .card, .business-directory-item, .directory-listing, .member-listing', { timeout: 30000 }).catch(() => log.warning('Timeout waiting for DOM - page might use a different CMS'));

            const title = await page.title();
            if (title.includes('Attention Required') || title.includes('Just a moment')) {
                throw new Error('Blocked by WAF. Retrying with residential proxy...');
            }

            const items = await page.$$('.ListingResults_All_CONTAINER, .gz-list-card, .mn-listing, .card, .business-directory-item, .directory-listing, .member-listing, .list-item');
            
            for (const item of items) {
                if (extractedCount >= maxLeads) break;

                const nameElement = await item.$('.ListingResults_All_TITLE, .gz-list-title, .mn-title, .card-title, h2, h3, .business-name');
                if (!nameElement) continue;
                const businessName = (await nameElement.innerText()).trim();

                const addressElement = await item.$('.ListingResults_All_ADDRESS, .gz-list-address, .mn-address, .address');
                const address = addressElement ? (await addressElement.innerText()).trim().replace(/\s+/g, ' ') : '';

                // Phones
                const phoneElement = await item.$('.ListingResults_All_PHONE1, .gz-list-phone, .mn-phone, .phone, a[href^="tel:"]');
                const phone = phoneElement ? (await phoneElement.innerText()).trim() : '';

                // Category
                const categoryElement = await item.$('.ListingResults_All_CATEGORIES, .gz-list-category, .mn-category, .category');
                const category = categoryElement ? (await categoryElement.innerText()).trim() : '';
                
                // Website
                const websiteElement = await item.$('.ListingResults_All_WEBSITE a, .gz-list-website a, .mn-website a, a[href^="http"]:not([href*="facebook.com"]):not([href*="twitter.com"]):not([href*="linkedin.com"])');
                const website = websiteElement ? await websiteElement.getAttribute('href') : '';
                
                const urlElement = await item.$('a[href*="/list/member/"], a.mn-print-url, .ListingResults_All_TITLE a, .gz-list-title a, h2 a, h3 a');
                const listingUrl = urlElement ? await urlElement.getAttribute('href') : '';
                const fullListingUrl = listingUrl && !listingUrl.startsWith('http') ? new URL(listingUrl, new URL(request.url).origin).toString() : listingUrl;

                if (businessName && businessName.length > 1) {
                    const record = {
                        businessName,
                        category,
                        address,
                        phone,
                        website,
                        listingUrl: fullListingUrl,
                        scrapedAt: new Date().toISOString()
                    };

                    await Actor.pushData(record);
                    await Actor.charge({ eventName: 'lead-extracted', count: 1 });
                    extractedCount++;
                    log.info(`✅ Extracted: ${businessName} (${extractedCount}/${maxLeads})`);
                }
            }

            // Pagination - handle various forms of "Next" buttons across platforms
            if (extractedCount < maxLeads) {
                const hasNextPage = await page.$('a.next, .pagination .next, a:has-text("Next"), a[aria-label="Next"]');
                if (hasNextPage) {
                    const nextUrl = await hasNextPage.getAttribute('href');
                    if (nextUrl && nextUrl !== '#') {
                        const absoluteUrl = new URL(nextUrl, new URL(request.url).origin).toString();
                        log.info(`Enqueuing next page: ${absoluteUrl}`);
                        await enqueueLinks({
                            urls: [absoluteUrl],
                        });
                    }
                }
            }
        },
        async failedRequestHandler({ request, log }) {
            log.error(`Failed request: ${request.url}`);
        }
    });

    const urls = Array.isArray(startUrls) ? startUrls.map(u => u.url) : [];
    if(urls.length > 0) {
         await crawler.addRequests(urls.map(url => ({ url })));
         armKillSwitch(crawler);
    await crawler.run();
    disarmKillSwitch();
    } else {
         log.error('No valid startUrls provided.');
    }

    log.info(`🎉 Done! Extracted ${extractedCount} US chamber of commerce leads.`);

} catch (error) {
    console.error('CRASH:', error);
    throw error;
} finally {
    await Actor.exit();
}
