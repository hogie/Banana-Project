import { Stack, StackProps, CfnOutput, Duration } from "aws-cdk-lib";
import { Construct } from "constructs";
import { HttpApi, HttpMethod } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import { Runtime } from "aws-cdk-lib/aws-lambda";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { join } from "path";

export class InfraStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const bananaHandler = new NodejsFunction(this, "BananaStandLambda", {
      entry: join(__dirname, "../../remote-banana.ts"),
      handler: "handler",
      runtime: Runtime.NODEJS_20_X,
      bundling: {
        target: "node20",
      },
      timeout: Duration.seconds(30),
      environment: {
        PARAM_DB_URL: "/banana-platform/db/url",
        PARAM_API_KEY: "/banana-platform/api-key",
        PARAM_SIGNING_SECRET: "/banana-platform/signing-secret",
      },
    });

    const dbParam = ssm.StringParameter.fromSecureStringParameterAttributes(
      this,
      "DbUrlParam",
      {
        parameterName: "/banana-platform/db/url",
      }
    );
    const apiKeyParam = ssm.StringParameter.fromSecureStringParameterAttributes(
      this,
      "ApiKeyParam",
      {
        parameterName: "/banana-platform/api-key",
      }
    );
    const signingParam =
      ssm.StringParameter.fromSecureStringParameterAttributes(
        this,
        "SigningParam",
        {
          parameterName: "/banana-platform/signing-secret",
        }
      );

    dbParam.grantRead(bananaHandler);
    apiKeyParam.grantRead(bananaHandler);
    signingParam.grantRead(bananaHandler);

    const lambdaIntegration = new HttpLambdaIntegration(
      "BananaStandIntegration",
      bananaHandler
    );

    const api = new HttpApi(this, "BananaStandApi", {
      apiName: "banana-stand",
    });

    const routes: Array<{ path: string; methods: HttpMethod[] }> = [
      { path: "/subscribe", methods: [HttpMethod.POST] },
      { path: "/consume", methods: [HttpMethod.POST] },
      { path: "/unsubscribe", methods: [HttpMethod.POST] },
      { path: "/status", methods: [HttpMethod.GET] },
      { path: "/peel", methods: [HttpMethod.POST] },
      { path: "/unpeel", methods: [HttpMethod.POST] },
    ];

    routes.forEach(({ path, methods }) => {
      api.addRoutes({
        path,
        methods,
        integration: lambdaIntegration,
      });
    });

    new CfnOutput(this, "BananaApiUrl", {
      value: api.apiEndpoint,
    });

    // Eater Lambda and API
    const eaterHandler = new NodejsFunction(this, "BananaEaterLambda", {
      entry: join(__dirname, "../../remote-banana-eater-lambda.ts"),
      handler: "handler",
      runtime: Runtime.NODEJS_20_X,
      bundling: {
        target: "node20",
      },
      timeout: Duration.seconds(30),
      environment: {
        PARAM_DB_URL: "/banana-platform/db/url",
        PARAM_API_KEY: "/banana-platform/api-key",
        PARAM_SIGNING_SECRET: "/banana-platform/signing-secret",
        BANANA_SERVER: api.apiEndpoint,
      },
    });

    dbParam.grantRead(eaterHandler);
    apiKeyParam.grantRead(eaterHandler);
    signingParam.grantRead(eaterHandler);

    const eaterIntegration = new HttpLambdaIntegration(
      "BananaEaterIntegration",
      eaterHandler
    );

    const eaterApi = new HttpApi(this, "BananaEaterApi", {
      apiName: "banana-eater",
    });

    const eaterRoutes: Array<{ path: string; methods: HttpMethod[] }> = [
      { path: "/wait", methods: [HttpMethod.POST] },
      { path: "/cancel", methods: [HttpMethod.POST] },
      { path: "/status", methods: [HttpMethod.GET] },
    ];

    eaterRoutes.forEach(({ path, methods }) => {
      eaterApi.addRoutes({
        path,
        methods,
        integration: eaterIntegration,
      });
    });

    eaterApi.addRoutes({
      path: "/banana-ready",
      methods: [HttpMethod.POST],
      integration: eaterIntegration,
    });

    eaterHandler.addEnvironment("CALLBACK_BASE_URL", eaterApi.apiEndpoint);
    new CfnOutput(this, "BananaEaterApiUrl", {
      value: eaterApi.apiEndpoint,
    });
  }
}
