import { TestBed } from '@angular/core/testing';
import { App } from './app';
import { LogAnalyzerService } from './services/log-analyzer.service';
import { ThemeService } from './services/theme.service';
import { I18nService } from './services/i18n.service';

describe('App', () => {
  let analyzerService: LogAnalyzerService;
  let themeService: ThemeService;
  let i18nService: I18nService;

  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [LogAnalyzerService, ThemeService, I18nService],
    }).compileComponents();

    analyzerService = TestBed.inject(LogAnalyzerService);
    themeService = TestBed.inject(ThemeService);
    i18nService = TestBed.inject(I18nService);
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    expect(app).toBeTruthy();
  });

  it('should initialize with an idle or ready status', () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    expect(['idle', 'parsing', 'ready']).toContain(analyzerService.status());
  });

  it('should toggle theme between dark and light', () => {
    expect(themeService.theme()).toBe('light');
    themeService.toggleTheme();
    expect(themeService.theme()).toBe('dark');
    themeService.toggleTheme();
    expect(themeService.theme()).toBe('light');
  });

  it('should toggle language between en and ar', () => {
    expect(i18nService.lang()).toBe('en');
    expect(i18nService.isRtl()).toBe(false);
    i18nService.toggleLang();
    expect(i18nService.lang()).toBe('ar');
    expect(i18nService.isRtl()).toBe(true);
    expect(i18nService.t('totalLines')).toBe('إجمالي الأسطر');
    i18nService.toggleLang();
    expect(i18nService.lang()).toBe('en');
    expect(i18nService.isRtl()).toBe(false);
  });

  it('should load realistic sample logs and generate report', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();

    analyzerService.loadSampleLogs();
    // Wait for in-memory / worker completion
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(analyzerService.report()).not.toBeNull();
    const report = analyzerService.report()!;
    expect(report.summary.totalLinesProcessed).toBeGreaterThan(30);
    expect(report.n1Patterns.length).toBeGreaterThanOrEqual(1);
    expect(report.traces.length).toBeGreaterThanOrEqual(3);
  });

  it('should load multi-service demo and enable cross-file correlation', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();

    analyzerService.loadMultiServiceDemo();
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(analyzerService.report()).not.toBeNull();
    expect(analyzerService.uploadedFiles().length).toBe(4);
    expect(analyzerService.activeView()).toBe('crossfile');

    const correlation = analyzerService.crossFileCorrelation();
    expect(correlation).toBeDefined();
    expect(['trace-9842-critical', 'e99812cc001a44bc']).toContain(correlation?.traceId);
    expect(correlation?.allLoadedFiles.length).toBe(4);
    expect(correlation?.fileTransitionHops.length).toBeGreaterThanOrEqual(2);
  });

  it('should toggle sidebar state and persist to localStorage', () => {
    localStorage.removeItem('logslicer_sidebar_open');
    // Default is open (true)
    expect(analyzerService.isSidebarOpen()).toBe(true);

    // Toggle to closed (false)
    analyzerService.toggleSidebar();
    expect(analyzerService.isSidebarOpen()).toBe(false);
    expect(localStorage.getItem('logslicer_sidebar_open')).toBe('false');

    // Toggle back to open (true)
    analyzerService.toggleSidebar();
    expect(analyzerService.isSidebarOpen()).toBe(true);
    expect(localStorage.getItem('logslicer_sidebar_open')).toBe('true');

    // Explicit setter
    analyzerService.setSidebarOpen(false);
    expect(analyzerService.isSidebarOpen()).toBe(false);
    expect(localStorage.getItem('logslicer_sidebar_open')).toBe('false');

    analyzerService.setSidebarOpen(true);
    expect(analyzerService.isSidebarOpen()).toBe(true);
    expect(localStorage.getItem('logslicer_sidebar_open')).toBe('true');
  });

  it('should filter sidebar threads by supplierId or Business Entity ID (beId)', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();

    analyzerService.loadMultiServiceDemo();
    await new Promise((resolve) => setTimeout(resolve, 100));

    const totalTraces = analyzerService.report()!.traces.length;
    expect(totalTraces).toBeGreaterThan(4);

    // Collapse sidebar and start in crossfile view to verify auto-open + view switch
    analyzerService.setSidebarOpen(false);
    analyzerService.setActiveView('crossfile');

    // 1. Select Supplier ID 5544 -> shows all 4 threads (including untraced exception thread) for supplier 5544
    analyzerService.toggleSupplierContextFilter({
      key: 'supplierId',
      label: 'Supplier ID',
      value: '5544',
      icon: 'storefront',
    });

    expect(analyzerService.isSidebarOpen()).toBe(true);
    expect(analyzerService.activeView()).toBe('explorer');
    expect(analyzerService.filteredTraces().map((t) => t.traceId).sort()).toEqual([
      'UNTRACED (be-api.log)',
      'e99812cc001a44bc',
      'f24604e102cba160',
      'trace-payment-302',
    ]);

    // 2. Select Business Entity ID -7 -> resolves all 4 threads for that supplier
    analyzerService.toggleSupplierContextFilter({
      key: 'beId',
      label: 'Business Entity ID',
      value: '-7',
      icon: 'apartment',
    });

    expect(analyzerService.activeSupplierFilter()?.value).toBe('-7');
    expect(analyzerService.activeSupplierFilter()?.linkedSupplierId).toBe('5544');
    expect(analyzerService.filteredTraces().map((t) => t.traceId).sort()).toEqual([
      'UNTRACED (be-api.log)',
      'e99812cc001a44bc',
      'f24604e102cba160',
      'trace-payment-302',
    ]);

    // 3. Select Supplier ID 4410 -> shows only trace-9842-critical
    analyzerService.toggleSupplierContextFilter({
      key: 'supplierId',
      label: 'Supplier ID',
      value: '4410',
      icon: 'storefront',
    });
    expect(analyzerService.filteredTraces().map((t) => t.traceId)).toEqual(['trace-9842-critical']);

    // 4. Toggling same supplier pill clears filter and restores all threads
    analyzerService.toggleSupplierContextFilter({
      key: 'supplierId',
      label: 'Supplier ID',
      value: '4410',
      icon: 'storefront',
    });
    expect(analyzerService.activeSupplierFilter()).toBeNull();
    expect(analyzerService.filteredTraces().length).toBe(totalTraces);
  });

  it('should build Context dropdown groups and filter traces and log entries on selection', async () => {
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();

    analyzerService.loadMultiServiceDemo();
    await new Promise((resolve) => setTimeout(resolve, 100));

    const initialTrace = analyzerService.selectedTrace()!;
    const groups = analyzerService.getContextDropdownGroups(initialTrace);
    const keys = groups.map((g) => g.key);
    expect(keys).toContain('orderId');
    expect(keys).toContain('supplierId');
    expect(keys).toContain('beId');
    expect(keys).toContain('sku');
    expect(keys).toContain('channelId');

    // Selecting SKU-9912 from SKU dropdown filters traces and auto-focuses trace-9842-critical
    analyzerService.setContextDropdownFilter('sku', 'SKU-9912');
    expect(analyzerService.filteredTraces().map((t) => t.traceId)).toEqual(['trace-9842-critical']);
    expect(analyzerService.selectedTraceId()).toBe('trace-9842-critical');
    expect(analyzerService.crossFileTraceId()).toBe('trace-9842-critical');

    const skuTrace = analyzerService.selectedTrace()!;
    const matchingLines = analyzerService.filterEntriesByActiveContext(skuTrace.entries, skuTrace.traceId);
    expect(matchingLines.length).toBeGreaterThan(0);
    expect(matchingLines.length).toBeLessThan(skuTrace.entries.length);
    expect(matchingLines.some((e) => e.message.includes('SKU-9912'))).toBe(true);

    // Toggling scope to full_trace returns all trace entries
    analyzerService.toggleContextLineScope();
    expect(analyzerService.contextFilterLineScope()).toBe('full_trace');
    expect(analyzerService.filterEntriesByActiveContext(skuTrace.entries, skuTrace.traceId).length).toBe(
      skuTrace.entries.length
    );

    // Multi-dropdown intersection: supplierId=5544 + channelId=WEB_CHECKOUT -> e99812cc001a44bc
    analyzerService.clearAllContextFilters();
    analyzerService.toggleContextLineScope(); // back to matching_lines
    analyzerService.setContextDropdownFilter('supplierId', '5544');
    analyzerService.setContextDropdownFilter('channelId', 'WEB_CHECKOUT');
    expect(analyzerService.filteredTraces().map((t) => t.traceId)).toEqual(['e99812cc001a44bc']);

    // Clearing restores all traces
    analyzerService.clearAllContextFilters();
    expect(analyzerService.hasActiveContextFilters()).toBe(false);
    expect(analyzerService.filteredTraces().length).toBe(analyzerService.report()!.traces.length);
  });
});
