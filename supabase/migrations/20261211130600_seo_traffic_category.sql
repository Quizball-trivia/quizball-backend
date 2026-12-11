-- PostHog bot_definitions.py (2026-11-30), in matching order. Case-sensitive literal
-- substring checks and regexes reproduce the existing dashboard classification.
-- This function participates in an index predicate. Introduce a new version and
-- build its index when changing rules so existing index entries stay consistent.
CREATE FUNCTION analytics.seo_traffic_category_v1(ua text)
RETURNS text LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $$
BEGIN
  RETURN CASE
    WHEN ua IS NULL THEN 'regular'
    WHEN ua = '' THEN 'no_user_agent'
    WHEN ua LIKE ANY (ARRAY[
      '%GPTBot%', '%Google-CloudVertexBot%', '%Google-Extended%', '%GoogleOther%', '%ClaudeBot%',
      '%Claude-Web%', '%anthropic-ai%', '%CCBot%', '%meta-externalagent%', '%Bytespider%',
      '%TikTokSpider%', '%cohere-ai%', '%Diffbot%', '%omgili%', '%Webzio-Extended%',
      '%Timpibot%', '%Amazonbot%', '%PetalBot%', '%Brightbot%', '%amazon-kendra%',
      '%TwilioKnowledge%', '%FirecrawlAgent%', '%firecrawl-search/%', '%FirecrawlLocal/%', '%amazon-QBusiness%',
      '%VelenPublicWebCrawler%', '%Inkeep-Crawler%', '%KhojifyBot%', '%AzureAI-SearchBot%', '%GrowthXBot%',
      '%RegieBrainBot%', '%IntelvaneBot%', '%ModelContextProtocol%', '%ResearchBot%', '%ABEvalBot%',
      '%OzDocsCrawler%', '%polygazer%', '%BIC-Probe%', '%AIWebIndex%', '%VioscaleAIBot%',
      '%LeapwaveVIP%', '%docs-puller%', '%ToolchestBot%', '%scopy-docs-crawler%', '%unstale-collector%',
      '%llms-txt-sync%', '%PromptingBot%', '%llm-code-docs-scraper%', '%whichapi-bot%', '%Codex-YCB2B%',
      '%PostHog-BusinessKnowledge%', '%LlmsTxtBot%', '%every-api/%', '%RightAIChoiceBot%', '%FlashBrain%',
      '%NagetBot%', '%ContextRocketBot%', '%AgentNativeSearchBot%', '%ElevenlabsCrawler%', '%rag-customer-support-ingest%',
      '%OmnichannelWebsiteIngestionBot%', '%llms-txt-check/%', '%ref-tools-crawler%', '%KimiBot/%', '%MistralAI-Training/%',
      '%AI2Bot%', '%Ai2Bot%', '%Context7-Crawler/%', '%Cloudflare-AutoRAG%', '%Cloudflare-AI-Search%',
      '%amazon-bedrock-knowledgebase-on-behalf-of-%', '%atlassian-bot%', '%ImagesiftBot%', '%SBIntuitionsBot%', '%img2dataset%',
      '%img2downloader%', '%laion-huggingface-processor%', '%ICC-Crawler/%', '%PostHogCrawler%', '%Reflectionbot%',
      '%code-docs-corpus/%', '%ConareBot%', '%atlaswiedzy/%', '%TrainingDataFoundationBot%', '%Docs-Mirrors-%',
      '%-docs-ingest%', '%ClawifiBot%', '%InfraStack surface reader%', '%GeneralRetrieval-Research%', '%AiInsightsBot%',
      '%imagelocbot%'
    ]) OR ua ~ '(?:kapa\.ai)' THEN 'ai_crawler'
    WHEN ua LIKE ANY (ARRAY[
      '%Claude-SearchBot%', '%PerplexityBot%', '%OAI-SearchBot%', '%Applebot-Extended%', '%ExaSearchBot/%',
      '%Kimi-SearchBot/%', '%MistralAI-Index/%', '%LinerBot/%', '%PhindBot%', '%TavilyBot%',
      '%Applebot/%', '%YouBot%', '%ShapBot%', '%Amzn-SearchBot%', '%LinkupBot%',
      '%KeenableBot%', '%zedsearch-bot/%'
    ]) THEN 'ai_search'
    WHEN ua LIKE ANY (ARRAY[
      '%Claude-User%', '%Perplexity-User%', '%ChatGPT-User%', '%meta-externalfetcher%', '%Meta-ExternalFetcher%',
      '%DuckAssistBot%', '%MistralAI-User%', '%Manus-User%', '%Google-NotebookLM%', '%Shap-User%',
      '%claude-code/%', '%claude-code-mcp-client%', '%GitHubCopilot%', '%OpenCode-User/%', '%GoogleAgent-URLContext%',
      '%Google-Jetski-Antigravity%', '%qodercli%', '%KiroServer/%', '%Augment-WebFetch/%', '%QwenCode/%',
      '%ZCode-WebFetch/%', '%deepseek-harness/%', '%ExaUser/%', '%amazon-Quick-on-behalf-of-%', '%grok-agent/%',
      '%PerplexityUser/%', '%Kimi-User/%', '%Liner-User/%', '%Gemini-Deep-Research%', '%Amzn-User/%',
      '%kagi-fetcher%', '%Mozilla-Tabstack/%', '%Google-Agent%', '%GoogleAgent-Mariner%', '%Amazon-Bedrock-AgentCore-Browser%',
      '%ZenaAI-DocResearch%', '%mdbrowse%', '%docs-reader%', '%vault-research-capture%', '%OpenAI File Downloader%',
      '%XaiImageApiFetch%'
    ]) OR ua ~ '(?:^opencode[/-])|(?:^Cursor/[0-9.]+ \()|(?:^MiniMaxAgent)|(?:desktop\.hog\.dev)|(?:mobile\.hog\.dev)|(?:agent\.hog\.dev)|(?:cloud\.hog\.dev)|(?:Claude/.*Electron)|(?:ChatGPT/.*Electron)' THEN 'ai_assistant'
    WHEN ua LIKE ANY (ARRAY[
      '%Googlebot%', '%bingbot%', '%Bingbot%', '%YandexBot%', '%Baiduspider%',
      '%DuckDuckBot%', '%Slurp%', '%Yeti/%', '%YisouSpider%', '%Sogou web spider%',
      '%pageburst%', '%360Spider%', '%Qwantbot%', '%DataForSeoBot%', '%AwarioBot%',
      '%ArchiveTeam ArchiveBot%', '%AdsBot-Google%', '%Google-InspectionTool%', '%Google-Food%', '%Google-Adwords%',
      '%google-structured-data-testing-tool%', '%adbeat%', '%Ads-Naver%', '%woorankreview%', '%Archive-It%',
      '%ArchiveBox%', '%Dataprovider%', '%TagInspector%', '%Mediapartners%', '%Siteimprove%',
      '%SeznamBot%', '%WPMU DEV%', '%Google Web Preview%', '%Blackboard%', '%Seekport%',
      '%ev-crawler%', '%AppEngine-Google%', '%WellKnownBot%', '%Asana%', '%charlotte%',
      '%ClueWeb-Crawler%', '%mwmbl%', '%MojeekBot%', '%meta-webindexer%', '%jobcrawler%',
      '%url-crawler%', '%FlamingoBot%', '%heritrix%', '%crawlcrawl-actors%', '%crawler\_eb\_germany%',
      '%redCactiBot%', '%BelleaireCrawler%', '%PersimmonDesignResearch%', '%barkReleasesBot%', '%prospector/%',
      '%YandexRenderResourcesBot%', '%YandexAccessibilityBot%', '%rewebbot%', '%Querit-SearchBot%', '%ImpactVibeDesignResearch%',
      '%crawl-engine%', '%CompanyFeedServer%', '%BranchenbuchBot%', '%ReachBot%', '%IbouBot%',
      '%Hypeline%', '%OldSchoolBot%', '%TutusooBot%', '%HiringRadarBot%', '%slopsearch-linux-crawler%',
      '%ForgeYourPathAiJobCrawler%', '%OkaraBot%', '%DesignMD-Extract-Bot%', '%LyonlBot%', '%Sokjan Crawler%',
      '%ScryBot%', '%Heexybot%', '%Zetlyn%', '%algorand-platform-newspaper%', '%VendiditBot%',
      '%Zee Company Intelligence%', '%NicheStuffBot%', '%Axiom-DocBot%', '%RealPressBot%', '%StraddleLibraryBot%',
      '%LurantaBot%', '%UnstenciledBot%', '%InloraBot%', '%EfficientRustCrawler%', '%DatalenkCreatorResearch%',
      '%Wrzutka-Bot%', '%Polon/%', '%Babel42Bot%', '%jscrawler%', '%PolycoreSupabaseDetector%',
      '%UnboundCompute-PublicSnapshot%', '%swissAItalentBot%', '%AtlasSearchBot%', '%KakaoBot%', '%ibou-search%',
      '%DittaBot%', '%T2Bot/%', '%CitePackBot%', '%ContextFetchBot%', '%MachBot/%',
      '%KERN-OSINT-Crawler%', '%NCKU-CSIE-WebMining%', '%PoliasBot%', '%DevParekhResearch%', '%TalarionSearchBot%',
      '%SofyaBot%', '%PkgSeer Documentation Crawler%', '%WorklynSearchBot%', '%SterkinmatchesLeadgen%', '%Brevva/%',
      '%FastCrawler/%', '%GTMStackResearch%', '%JobSearchBot%', '%Walsingham/%', '%SubBegoneBot%',
      '%scrape-site/%', '%RevnoxBot%', '%AlterionLabs/%', '%usehardal-analytics-crawler%', '%Yoinka-Events%',
      '%Coveobot%', '%coccoc%', '%Algolia Crawler%', '%ia\_archiver%', '%Turnitin%',
      '%FeedFetcher-Google%', '%AmazonSelectionExplorerBot%', '%Bravebot%', '%Kagibot%', '%CREDBot%',
      '%SearchMisterBot%', '%SearcliBot%', '%RiverBot%', '%BashBot%'
    ]) OR ua ~ '(?:archive\.org_bot)|(?:bne\.es_bot)|(?:matnx\.com/bot)' THEN 'search_crawler'
    WHEN ua LIKE ANY (ARRAY[
      '%AhrefsSiteAudit%', '%AhrefsBot%', '%Barkrowler%', '%SemrushBot%', '%SERankingBacklinksBot%',
      '%MJ12bot%', '%DotBot%', '%Lighthouse%', '%MeltwaterNews%', '%SiteAuditBot%',
      '%Screaming Frog SEO Spider%', '%PTST%', '%Google-AdWords-Express%', '%meta-externalads%', '%Taboolabot%',
      '%DareBoost%', '%SnapchatAds%', '%MarketGoo%', '%oncrawl%', '%BrightEdge Crawler%',
      '%SearchAtlas Bot%', '%MBCrawler%', '%AffsignalCrawler%', '%RankyDockyBot%', '%pricingbrief-bot%',
      '%SolvedEarthPriceBot%', '%SiteavailObservatory%', '%appzbot%', '%Optimize Pilot Research Bot%', '%LaunchReadyCodeBot%',
      '%PricingArchiveBot%', '%SEOMasterBot%', '%CanICancelIt-LinkCheck%', '%serpstatbot%', '%StackPick%',
      '%UXXRAYBot%', '%NoFluffGraderBot%', '%PagePilot-SiteAudit%', '%double-ats-customer-discoverer%', '%BenchRankBot%',
      '%QlyzeBot%', '%AutozellaBot%', '%DottpaceAudit%', '%Clearscopebot%', '%OAI-AdsBot/%',
      '%Google-Display-Ads-Bot%'
    ]) OR ua ~ '(?:seo4ajax.com)|(?:linkchecker.pro)' THEN 'seo_crawler'
    WHEN ua LIKE ANY (ARRAY[
      '%FacebookBot%', '%facebookexternalhit%', '%Twitterbot%', '%LinkedInBot%', '%Pinterest%',
      '%Slackbot%', '%Slack-ImgProxy%', '%TelegramBot%', '%WhatsApp%', '%GoogleImageProxy%',
      '%Iframely%', '%SkypeUriPreview%', '%Viber%', '%BingPreview%', '%Bluesky%',
      '%Snap URL Preview Service%', '%vercel-screenshot%', '%Google-PageRenderer%', '%MicrosoftPreview%', '%Discordbot%',
      '%PagePeeker%', '%Unfurlist%', '%Facebot%', '%googlemessages/%'
    ]) OR ua ~ '(?:Synapse \(bot)' THEN 'social_crawler'
    WHEN ua LIKE ANY (ARRAY[
      '%Pingdom%', '%UptimeRobot%', '%Site24x7%', '%StatusCake%', '%Google-Ads-Conversions%',
      '%Datadog%', '%GrafanaSyntheticMonitoring%', '%DMBrowser%', '%DigitalOcean Uptime Probe%', '%HubSpot%',
      '%Checkly%', '%RuxitSynthetic%', '%Google-Safety%', '%GTmetrix%', '%Google-Structured-Data-Testing%',
      '%SEBot-WA%', '%Better Uptime Bot%', '%BitSightBot%', '%AccessibleWebBot%', '%Stripebot%',
      '%oast%', '%CookieScript%', '%OhDear%', '%kinsta-bot%', '%CensysInspect%',
      '%Catchpoint%', '%Foregenix%', '%bitdiscovery%', '%SecurityHeaders%', '%InternetMeasurement%',
      '%OKX-dolphin-crawler%', '%Splunk Synthetics%', '%Detectify%', '%Ghost Inspector%', '%Monsidobot%',
      '%Cookiebot%', '%KalleWorks-Monitor%', '%LosClouds-Monitor%', '%Exit1-Website-Monitor%', '%UptimeWizardBot%',
      '%PreflightBot%', '%MerchantSecurityScanner%', '%PulseWatch-Prober%', '%Scryer/%', '%UnusualAgentAudit%',
      '%VersionWatchBot%', '%a14y/%', '%UptimeLensBot%', '%InterruptIndexBot%', '%CurbCutScanner%',
      '%VantageBot%', '%NimbusBlocklistSync%', '%HonestClaw-Scanner%', '%PricingWatchBot%', '%ORBIQ Research Lab%',
      '%StackClarityWatcher%', '%RimetryStatusBot%', '%lychee/%', '%Consul Health Check%', '%Google-Site-Verification/%',
      '%Google Search Console%', '%CloudflareObservatory/%', '%SentryUptimeBot%', '%Amazon-Route53-Health-Check-Service%', '%GoogleStackdriverMonitoring-UptimeChecks%',
      '%HetrixTools%', '%projectdiscovery/nuclei%', '%Acunetix%', '%l9scan/%', '%Cortex-Xpanse%',
      '%NetcraftSurveyAgent%', '%Blackbox Exporter/%', '%markdown-link-check/%', '%link-check/%'
    ]) OR ua ~ '(?:heap\.page source monitor)|(?:latency\.app/bot)' THEN 'monitoring'
    WHEN ua LIKE ANY (ARRAY[
      '%curl/%', '%Wget%', '%python-requests%', '%axios%', '%node-fetch%',
      '%Go-http-client%', '%okhttp%', '%Apache-HttpClient%', '%libwww-perl%', '%Scrapy%',
      '%httpx%', '%Google-Apps-Script%', '%undici%', '%Bun/%', '%Deno/%',
      '%Python-urllib/%', '%GuzzleHttp/%', '%reqwest/%', '%lua-resty-http/%', '%PostmanRuntime/%',
      '%PowerShell/%', '%aria2/%', '%HTTrack%', '%crawl4ai%', '%Vercel Edge Functions%',
      '%Google-Cloud-Scheduler%', '%Google-Cloud-Tasks%', '%CookieHubScan%', '%Convertify%', '%GoogleDocs%',
      '%zgrab%', '%aiohttp%', '%AmazonSellerInitiatedListing%', '%nmap%', '%Chrome Privacy Preserving Prefetch Proxy%',
      '%scrapibara%'
    ]) OR ua ~ '(?:^curl$)|(?:^node$)|(?:^Java/)|(?:^colly)|(?:^n8n$)|(?:^Ruby$)|(?:^got \()' THEN 'http_client'
    WHEN ua LIKE ANY (ARRAY[
      '%PlayStore-Google%', '%Amazon CloudFront%', '%AmazonProductDiscovery%', '%Google-BusinessLinkVerification%', '%Storebot-Google%',
      '%Google-Read-Aloud%', '%Google-Appointments%', '%Google-Actions%', '%OneTrust%', '%MrAnandPortfolio%',
      '%PostHogImageFetcherBot%', '%1nsight-logo-fetcher%'
    ]) THEN 'http_client'
    WHEN ua LIKE ANY (ARRAY[
      '%Lightpanda%', '%Mozlila/%', '%HeadlessChrome%', '%PhantomJS%', '%Puppeteer%',
      '%Playwright%', '%Selenium%', '%SlimerJS%', '%wkhtmltopdf%'
    ]) OR ua ~ '(?:\) AppleWebKit/537\.36 Chrome/)|(?:Chrome/1\d\d.*Edge/1[2-8]\.)|(?:Safari/537\.3$)|(?:AppleWebKit/537\.36$)|(?:(^\s|\s$))|(?:^Mozilla/5\.0$)|(?:Chrome/\d+\.\d+\.\d+\.\d{4,} (Mobile )?Safari/537\.36$)' THEN 'headless_browser'
    ELSE 'regular'
  END;
END;
$$;
