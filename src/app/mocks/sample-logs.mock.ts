/**
 * Realistic Sample Microservices Log Dataset Generator
 * Features:
 * - Spring Boot Sleuth / Micrometer multi-service distributed traces:
 *   - Clean multi-hop: Ordering -> be-api -> b2b-product-api (Trace ID: f24604e102cba160)
 *   - Error / non-200 trace: Ordering -> be-api with HTTP 500, com.fawry.* stack trace & cascading errors (Trace ID: e99812cc001a44bc)
 *   - N+1 loop & Repetitive Bursts trace: Ordering database branch loop (Trace ID: trace-9842-critical)
 *   - Standalone payment trace: payment-service with Slow hop > 500ms (Trace ID: trace-payment-302)
 */

export function generateRealisticSampleLogs(): string {
  const multi = generateMultiServiceLogFiles();
  return multi.map((f) => f.content).join('\n');
}

export function generateMultiServiceLogFiles(): { fileName: string; content: string }[] {
  // Sleuth / Micrometer trace IDs
  const tClean = 'f24604e102cba160';
  const tError = 'e99812cc001a44bc';
  const tN1 = 'trace-9842-critical';
  const tPayment = 'trace-payment-302';

  // 1. Ordering.log (Primary ingress service with Sleuth format)
  const orderingLines: string[] = [
    '2026-11-18 13:50:00.001  INFO [Ordering,,,] 1396580 --- [main] c.f.o.OrderingApplication              : Starting OrderingApplication v3.2.1 on ordering-node-01',
    '2026-11-18 13:50:00.045  INFO [Ordering,,,] 1396580 --- [main] o.s.b.w.e.tomcat.TomcatWebServer       : Tomcat initialized with port 9080 (http)',
    '2026-11-18 13:50:01.100 DEBUG [Ordering,,,] 1396580 --- [http-nio-9080-exec-01] o.s.s.w.FilterChainProxy : Securing GET /actuator/health',
    '2026-11-18 13:50:01.102  INFO [Ordering,,,] 1396580 --- [http-nio-9080-exec-01] c.f.o.c.HealthController : GET /actuator/health HTTP/1.1 200 OK',

    // Trace f24604e102cba160 - Clean Multi-Service distributed call with loop burst
    `2026-11-18 13:53:53.150  INFO [Ordering,${tClean},${tClean},true] 1396581 --- [http-nio-9080-exec-53] c.f.o.c.OrderController         : Received order checkout request for cart #CRT-4921 orderId: ORD-8819 supplier Id 5544 beId -7 deviceId POS-881`,
    `2026-11-18 13:53:53.154  INFO [Ordering,${tClean},${tClean},true] 1396581 --- [http-nio-9080-exec-53] c.f.o.i.client.OrderingHTTPClient        : HTTP Request send  URL  => [http://10.100.80.72:9080/be-api/business-entities/-7/branches/active]`,
    `2026-11-18 13:53:53.154  INFO [Ordering,${tClean},${tClean},true] 1396581 --- [http-nio-9080-exec-53] c.f.o.i.client.OrderingHTTPClient        : HTTP Request send  Body => null`,
    `2026-11-18 13:53:53.185  INFO [Ordering,${tClean},${tClean},true] 1396581 --- [http-nio-9080-exec-53] c.f.o.i.client.OrderingHTTPClient        : HTTP Response code : 200`,
  ];

  // Consecutive Repetitive Burst: SupplierServiceImpl & SettingsServiceImpl inside loop
  for (let b = 1; b <= 6; b++) {
    orderingLines.push(
      `2026-11-18 13:53:53.19${b} DEBUG [Ordering,${tClean},${tClean},true] 1396581 --- [http-nio-9080-exec-53] com.fawry.ordering.service.SupplierServiceImpl : Querying supplier discount rules for supplier Id 5544 tier ${b}`,
      `2026-11-18 13:53:53.20${b} DEBUG [Ordering,${tClean},${tClean},true] 1396581 --- [http-nio-9080-exec-53] com.fawry.ordering.service.SettingsServiceImpl : Checking runtime policy flag for channelId MOBILE_APP rule ${b}`
    );
  }

  orderingLines.push(
    `2026-11-18 13:53:53.250  INFO [Ordering,${tClean},${tClean},true] 1396581 --- [http-nio-9080-exec-53] c.f.o.s.OrderService               : Order #ORD-8819 created successfully amount: 320.50 duration=100ms`,

    // Trace e99812cc001a44bc - Error trace with non-200 HTTP 500 response, business context & cascading error
    `2026-11-18 14:10:02.100  INFO [Ordering,${tError},${tError},true] 1396582 --- [http-nio-9080-exec-54] c.f.o.c.OrderController         : Processing payment authorization for orderId: ORD-9912 supplierId 5544 beId -7 deviceId POS-990 channelId WEB_CHECKOUT`,
    `2026-11-18 14:10:02.105  INFO [Ordering,${tError},${tError},true] 1396582 --- [http-nio-9080-exec-54] c.f.o.i.client.OrderingHTTPClient        : HTTP Request send  URL  => [http://10.100.80.72:9080/be-api/business-entities/-7/checkout]`,
    `2026-11-18 14:10:02.106  INFO [Ordering,${tError},${tError},true] 1396582 --- [http-nio-9080-exec-54] c.f.o.i.client.OrderingHTTPClient        : HTTP Request send  Body => {"orderId":"ORD-9912","amount":320.50,"beId":-7,"supplierId":5544}`,
    `2026-11-18 14:10:02.245  WARN [Ordering,${tError},${tError},true] 1396582 --- [http-nio-9080-exec-54] c.f.o.i.client.OrderingHTTPClient        : HTTP Response code : 500`,
    `2026-11-18 14:10:02.250 ERROR [Ordering,${tError},${tError},true] 1396582 --- [http-nio-9080-exec-54] com.fawry.ordering.service.OrderService               : Downstream be-api service failure: Remote returned HTTP 500 Internal Server Error
org.springframework.web.client.HttpServerErrorException$InternalServerError: 500 Internal Server Error: "{"error":"Business entity branch not found"}"
	at org.springframework.web.client.HttpServerErrorException.create(HttpServerErrorException.java:100)
	at com.fawry.ordering.client.OrderingHTTPClient.execute(OrderingHTTPClient.java:88)
	at com.fawry.ordering.service.OrderService.processCheckout(OrderService.java:214)`,
    `2026-11-18 14:10:02.252 ERROR [Ordering,${tError},${tError},true] 1396582 --- [http-nio-9080-exec-54] com.fawry.ordering.filter.ExceptionLoggingFilter    : Request failed with status 500 for orderId: ORD-9912`,
    `2026-11-18 14:10:02.310 ERROR [Ordering,${tError},${tError},true] 1396582 --- [http-nio-9080-exec-54] com.fawry.ordering.service.OrderService               : Downstream be-api service failure: Remote returned HTTP 500 Internal Server Error
org.springframework.web.client.HttpServerErrorException$InternalServerError: 500 Internal Server Error: "{"error":"Business entity branch not found"}"
	at org.springframework.web.client.HttpServerErrorException.create(HttpServerErrorException.java:100)
	at com.fawry.ordering.client.OrderingHTTPClient.execute(OrderingHTTPClient.java:88)
	at com.fawry.ordering.service.OrderService.processCheckout(OrderService.java:214)`,
    `2026-11-18 14:10:02.315 ERROR [Ordering,${tError},${tError},true] 1396582 --- [http-nio-9080-exec-54] com.fawry.ordering.filter.ExceptionLoggingFilter    : Request failed with status 500 for orderId: ORD-9912`
  );

  // Trace trace-9842-critical - N+1 database bottleneck loop
  orderingLines.push(
    `2026-11-18 14:22:01.000  INFO [Ordering,${tN1},1a2b3c4d,true] 1396583 --- [http-nio-9080-exec-55] c.f.o.c.OrderController         : Ingress batch order resolution for orderId: ORD-9950 supplierId 4410 SKU: SKU-9912 25 store branches`,
    `2026-11-18 14:22:01.020 DEBUG [Ordering,${tN1},1a2b3c4d,true] 1396583 --- [http-nio-9080-exec-55] org.hibernate.SQL                     : select c.id, c.name from customers c where c.customer_id = 8831`
  );

  // Generate 25 N+1 query loop lines for Ordering in trace tN1
  const baseOrderEpoch = new Date('2026-11-18T14:22:01.050Z').getTime();
  for (let i = 1; i <= 25; i++) {
    const branchId = 100 + i;
    const itemEpoch = new Date(baseOrderEpoch + (i - 1) * 45);
    orderingLines.push(
      `${itemEpoch.toISOString()} DEBUG [Ordering,${tN1},1a2b3c4d,true] 1396583 --- [http-nio-9080-exec-55] org.hibernate.SQL                     : SELECT * FROM branches WHERE branch_id = ${branchId}`
    );
  }
  orderingLines.push(
    `2026-11-18 14:22:02.250  INFO [Ordering,${tN1},1a2b3c4d,true] 1396583 --- [http-nio-9080-exec-55] c.f.o.s.OrderService               : Order #ORD-9950 branches validated successfully duration=1250ms`
  );

  // Generate 7 HTTP calls across microservices for trace tN1 (Ordering -> be-api) to demonstrate 5-by-5 pagination
  for (let i = 1; i <= 7; i++) {
    const callEpoch = new Date(baseOrderEpoch + 1300 + (i - 1) * 40);
    const respEpoch = new Date(baseOrderEpoch + 1300 + (i - 1) * 40 + 20);
    orderingLines.push(
      `${callEpoch.toISOString()}  INFO [Ordering,${tN1},1a2b3c4d,true] 1396583 --- [http-nio-9080-exec-55] c.f.o.i.client.OrderingHTTPClient        : HTTP Request send  URL  => [http://10.100.80.72:9080/be-api/branches/${100 + i}]`,
      `${callEpoch.toISOString()}  INFO [Ordering,${tN1},1a2b3c4d,true] 1396583 --- [http-nio-9080-exec-55] c.f.o.i.client.OrderingHTTPClient        : HTTP Request send  Body => {"branchId":${100 + i}}`,
      `${respEpoch.toISOString()}  INFO [Ordering,${tN1},1a2b3c4d,true] 1396583 --- [http-nio-9080-exec-55] c.f.o.i.client.OrderingHTTPClient        : HTTP Response code : 200`
    );
  }

  // 2. be-api.log (Business Entities Microservice)
  const beApiLines: string[] = [
    '2026-11-18 13:50:00.010  INFO [be-api,,,] 88410 --- [main] c.f.b.BusinessEntityApplication        : Business Entity API ready on port 9080',
    '2026-11-18 13:50:00.080 DEBUG [be-api,,,] 88410 --- [nio-9080-exec-01] o.s.s.w.FilterChainProxy : Securing GET /actuator/health',
    '2026-11-18 13:50:00.082  INFO [be-api,,,] 88410 --- [nio-9080-exec-01] c.f.b.c.HealthController : GET /actuator/health HTTP/1.1 200 OK',

    // Trace f24604e102cba160 - be-api receives request from Ordering and calls b2b-product-api
    `2026-11-18 13:53:53.156  INFO [be-api,${tClean},a11b22c33d44,true] 88412 --- [http-nio-8080-exec-12] c.f.b.c.BranchController       : Received active branches request for entity -7`,
    `2026-11-18 13:53:53.160  INFO [be-api,${tClean},a11b22c33d44,true] 88412 --- [http-nio-8080-exec-12] c.f.b.client.ProductClient               : HTTP Request send  URL  => [http://10.100.80.75:9090/b2b-product-api/catalog/items/summary]`,
    `2026-11-18 13:53:53.160  INFO [be-api,${tClean},a11b22c33d44,true] 88412 --- [http-nio-8080-exec-12] c.f.b.client.ProductClient               : HTTP Request send  Body => {"entityId":-7}`,
    `2026-11-18 13:53:53.178  INFO [be-api,${tClean},a11b22c33d44,true] 88412 --- [http-nio-8080-exec-12] c.f.b.client.ProductClient               : HTTP Response code : 200`,
    `2026-11-18 13:53:53.184  INFO [be-api,${tClean},a11b22c33d44,true] 88412 --- [http-nio-8080-exec-12] c.f.b.s.BranchService             : Dispatched 12 active branch records duration=28ms`,

    // Trace e99812cc001a44bc - be-api throws EntityNotFoundException with Root Cause & com.fawry.* Stack
    `2026-11-18 14:10:02.108  INFO [be-api,${tError},b99c88d77e66,true] 88412 --- [http-nio-8080-exec-15] c.f.b.c.CheckoutController     : Ingress checkout request for branch beId -7 supplierId 5544 orderId: ORD-9912`,
    `2026-11-18 14:10:02.180 ERROR [be-api,${tError},b99c88d77e66,true] 88412 --- [http-nio-8080-exec-15] com.fawry.b2b.service.BranchService             : Failed to lookup active entity -7
com.fawry.b2b.exception.EntityNotFoundException: Entity -7 is flagged as archived or inactive
	at com.fawry.b2b.service.BranchService.findActiveBranch(BranchService.java:142)
	at com.fawry.b2b.controller.CheckoutController.processCheckout(CheckoutController.java:55)
	at org.springframework.web.method.support.InvocableHandlerMethod.doInvoke(InvocableHandlerMethod.java:207)
	at org.springframework.web.method.support.InvocableHandlerMethod.invokeForRequest(InvocableHandlerMethod.java:152)
	at org.springframework.web.servlet.mvc.method.annotation.ServletInvocableHandlerMethod.invokeAndHandle(ServletInvocableHandlerMethod.java:118)
	at org.apache.catalina.core.StandardWrapperValve.invoke(StandardWrapperValve.java:197)
	at org.apache.catalina.core.StandardContextValve.invoke(StandardContextValve.java:97)
	at java.base/jdk.internal.reflect.NativeMethodAccessorImpl.invoke0(Native Method)
Caused by: com.fawry.common.exception.RecordInactiveException: DB record -7 status=0 inactive for supplier Id 5544
	at com.fawry.b2b.repository.BranchRepository.checkActiveStatus(BranchRepository.java:89)
	at com.fawry.b2b.service.BranchService.findActiveBranch(BranchService.java:138)
	... 28 more`,
    `2026-11-18 14:10:02.220 ERROR [be-api,${tError},b99c88d77e66,true] 88412 --- [http-nio-8080-exec-15] com.fawry.b2b.service.BranchService             : Failed to lookup active entity -7`,
    `2026-11-18 14:10:02.240  WARN [be-api,${tError},b99c88d77e66,true] 88412 --- [http-nio-8080-exec-15] com.fawry.b2b.handler.GlobalExceptionHandler : Returning HTTP 500 status for EntityNotFoundException`,
  ];

  // Trace trace-9842-critical - Ingress handling for the 7 branch queries
  for (let i = 1; i <= 7; i++) {
    const ingressEpoch = new Date(baseOrderEpoch + 1300 + (i - 1) * 40 + 5);
    beApiLines.push(
      `${ingressEpoch.toISOString()}  INFO [be-api,${tN1},b99c88d77e${i}${i},true] 88412 --- [http-nio-8080-exec-16] c.f.b.c.BranchController       : Received branch lookup request for branchId ${100 + i}`,
      `${ingressEpoch.toISOString()}  INFO [be-api,${tN1},b99c88d77e${i}${i},true] 88412 --- [http-nio-8080-exec-16] c.f.b.s.BranchService          : Branch ${100 + i} active status=true`
    );
  }

  // 3. b2b-product-api.log (Catalog & Inventory Microservice)
  const productApiLines: string[] = [
    '2026-11-18 13:50:00.020  INFO [b2b-product-api,,,] 44100 --- [main] c.f.p.ProductCatalogApplication      : B2B Product API running on port 9090',
    '2026-11-18 13:50:00.090 DEBUG [b2b-product-api,,,] 44100 --- [nio-9090-exec-01] c.f.p.HealthCheck : GET /actuator/health HTTP/1.1 200 OK',

    // Trace f24604e102cba160 - b2b-product-api processes catalog query
    `2026-11-18 13:53:53.162  INFO [b2b-product-api,${tClean},c33d44e55f66,true] 44101 --- [http-nio-9090-exec-04] c.f.p.c.CatalogController      : Ingress GET /catalog/items/summary for beId -7`,
    `2026-11-18 13:53:53.165 DEBUG [b2b-product-api,${tClean},c33d44e55f66,true] 44101 --- [http-nio-9090-exec-04] org.hibernate.SQL                     : select p.item_id, p.sku, p.name from product_catalog p where p.active = 1`,
    `2026-11-18 13:53:53.176  INFO [b2b-product-api,${tClean},c33d44e55f66,true] 44101 --- [http-nio-9090-exec-04] c.f.p.s.CatalogService            : Catalog summary resolved 45 items duration=14ms`,
  ];

  // 4. payment-service.log (Demonstrates bypassed service for tClean and tError, and SLOW hop > 500ms for tPayment)
  const paymentLines: string[] = [
    '2026-11-18 13:50:00.030  INFO [payment-service,,,] 21000 --- [main] c.f.p.PaymentServiceApplication      : Payment Service online on port 9095',
    `2026-11-18 14:15:00.100  INFO [payment-service,${tPayment},d44e55f66a77,true] 21002 --- [nio-9095-exec-02] c.f.p.c.PaymentController : Ingress charge authorization for orderId: ORD-1192 supplierId 5544 amount: 450.00`,
    `2026-11-18 14:15:00.105  INFO [payment-service,${tPayment},d44e55f66a77,true] 21002 --- [nio-9095-exec-02] c.f.p.c.PaymentClient     : HTTP Request send  URL  => [https://api.stripe.com/v1/charges]`,
    `2026-11-18 14:15:00.106  INFO [payment-service,${tPayment},d44e55f66a77,true] 21002 --- [nio-9095-exec-02] c.f.p.c.PaymentClient     : HTTP Request send  Body => {"orderId":"ORD-1192","amount":45000}`,
    `2026-11-18 14:15:00.725  INFO [payment-service,${tPayment},d44e55f66a77,true] 21002 --- [nio-9095-exec-02] c.f.p.c.PaymentClient     : HTTP Response code : 200`,
    `2026-11-18 14:15:00.730  INFO [payment-service,${tPayment},d44e55f66a77,true] 21002 --- [nio-9095-exec-02] c.f.p.c.PaymentController : External payment charge settled duration=620ms status=PAID`,
  ];

  return [
    { fileName: 'Ordering.log', content: orderingLines.join('\n') },
    { fileName: 'be-api.log', content: beApiLines.join('\n') },
    { fileName: 'b2b-product-api.log', content: productApiLines.join('\n') },
    { fileName: 'payment-service.log', content: paymentLines.join('\n') },
  ];
}

export const SAMPLE_LOGS: string = generateRealisticSampleLogs();
export const MULTI_SERVICE_FILES = generateMultiServiceLogFiles();
