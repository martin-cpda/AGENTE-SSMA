import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';

/**
 * stack-frontend-aws
 *
 * Capa de entrega del frontend del chatbot:
 *   WAF (scope CLOUDFRONT, us-east-1) -> CloudFront (OAC) -> S3 privado (sitio estático).
 *
 * Nota: el WebACL con scope CLOUDFRONT debe vivir en us-east-1 (este stack lo está).
 */
export class FrontendStack extends cdk.Stack {
  public readonly distributionDomainName: string;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Bucket privado del sitio estático (servido solo vía CloudFront/OAC).
    const siteBucket = new s3.Bucket(this, 'SiteBucket', {
      versioned: true, // guía: Bucket Versioning Enabled
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // dev — endurecer en prod
      autoDeleteObjects: true,
    });

    const wafVisibility = (metricName: string): wafv2.CfnWebACL.VisibilityConfigProperty => ({
      cloudWatchMetricsEnabled: true,
      metricName,
      sampledRequestsEnabled: true,
    });

    // Helper para reglas de grupo administrado de AWS (override None = bloquea).
    const managedRule = (
      name: string,
      priority: number,
      metricName: string,
    ): wafv2.CfnWebACL.RuleProperty => ({
      name,
      priority,
      overrideAction: { none: {} },
      statement: {
        managedRuleGroupStatement: { vendorName: 'AWS', name },
      },
      visibilityConfig: wafVisibility(metricName),
    });

    // WebACL: 5 reglas mínimas de seguridad (guía frontend-s3-cloudfront-waf).
    // Orden de prioridad: Common -> KnownBadInputs -> IpReputation -> SQLi -> RateLimit.
    const webAcl = new wafv2.CfnWebACL(this, 'FrontendWebAcl', {
      name: 'braskem-ssma-frontend-acl',
      defaultAction: { allow: {} },
      scope: 'CLOUDFRONT',
      visibilityConfig: wafVisibility('frontend-web-acl'),
      rules: [
        managedRule('AWSManagedRulesCommonRuleSet', 1, 'aws-common-rule-set'),
        managedRule('AWSManagedRulesKnownBadInputsRuleSet', 2, 'aws-known-bad-inputs'),
        managedRule('AWSManagedRulesAmazonIpReputationList', 3, 'aws-ip-reputation'),
        managedRule('AWSManagedRulesSQLiRuleSet', 4, 'aws-sqli-rule-set'),
        {
          name: 'RateLimitPerIp',
          priority: 5,
          action: { block: {} },
          // Guía: 1000 requests / 5 min por IP (la ventana de WAF es de 5 min).
          statement: {
            rateBasedStatement: { limit: 1000, aggregateKeyType: 'IP' },
          },
          visibilityConfig: wafVisibility('rate-limit-per-ip'),
        },
      ],
    });

    // CloudFront con Origin Access Control hacia el bucket privado.
    const distribution = new cloudfront.Distribution(this, 'SiteDistribution', {
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(siteBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        // Guía: GET, HEAD (+ OPTIONS para preflight CORS).
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED, // guía (Managed)
        responseHeadersPolicy: cloudfront.ResponseHeadersPolicy.SECURITY_HEADERS, // guía (HSTS, etc.)
        compress: true, // guía: Compress objects automatically
      },
      // Guía: Use only North America and Europe.
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      defaultRootObject: 'index.html',
      webAclId: webAcl.attrArn,
      // Routing tipo SPA: errores -> index.html
      errorResponses: [
        { httpStatus: 403, responseHttpStatus: 200, responsePagePath: '/index.html' },
        { httpStatus: 404, responseHttpStatus: 200, responsePagePath: '/index.html' },
      ],
    });

    // TODO: cuando exista el build del frontend, desplegar con BucketDeployment:
    //   new s3deploy.BucketDeployment(this, 'DeploySite', {
    //     sources: [s3deploy.Source.asset('<ruta-al-build>')],
    //     destinationBucket: siteBucket,
    //     distribution,
    //     distributionPaths: ['/*'],
    //   });

    this.distributionDomainName = distribution.distributionDomainName;

    new cdk.CfnOutput(this, 'DistributionDomainName', {
      value: distribution.distributionDomainName,
    });
    new cdk.CfnOutput(this, 'SiteBucketName', { value: siteBucket.bucketName });
    new cdk.CfnOutput(this, 'WebAclArn', { value: webAcl.attrArn });
  }
}
