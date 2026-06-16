import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { WebSocketLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';

/**
 * stack-chatbot-workflow
 *
 * Núcleo de mensajería y orquestación en tiempo real del chatbot agéntico:
 * WebSocket API Gateway -> Lambdas -> SNS (Messages Topic) -> SQS (Incoming/Outgoing)
 * -> Request Handler -> AgentCore -> respuesta de vuelta al cliente.
 *
 * Las 4 Lambdas Python viven en `infra/lambdas/` (sin modificar).
 */
export class ChatbotWorkflowStack extends cdk.Stack {
  /** Endpoint WebSocket (wss://...) para el frontend. */
  public readonly webSocketUrl: string;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Raíz de los assets de las Lambdas (dentro del proyecto CDK: infra/lambdas).
    const lambdasRoot = path.join(__dirname, '..', 'lambdas');

    // ---------------------------------------------------------------------
    // DynamoDB
    // ---------------------------------------------------------------------
    const connectionsTable = new dynamodb.Table(this, 'ConnectionsTable', {
      partitionKey: { name: 'connectionId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST, // On-demand (guía)
      removalPolicy: cdk.RemovalPolicy.DESTROY, // dev — endurecer en prod
    });
    // GSI byUser: consultar conexiones por usuario (guía chatbot-workflow-websocket).
    connectionsTable.addGlobalSecondaryIndex({
      indexName: 'byUser',
      partitionKey: { name: 'userId', type: dynamodb.AttributeType.STRING },
    });

    // Usada por el request-handler (env + IAM). El código aún no la lee; se provisiona.
    // Esquema según guía: PK SessionId, SK UserId, GSI byUserId (PK UserId).
    const sessionsTable = new dynamodb.Table(this, 'SessionsTable', {
      partitionKey: { name: 'SessionId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'UserId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST, // On-demand (guía)
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    sessionsTable.addGlobalSecondaryIndex({
      indexName: 'byUserId',
      partitionKey: { name: 'UserId', type: dynamodb.AttributeType.STRING },
    });

    // La consume el agente de AgentCore (stack-agentcore) y el prompt_handler.
    // PK Id (mayúscula) según guías. Solo se crea y exporta.
    const promptsTable = new dynamodb.Table(this, 'PromptsTable', {
      partitionKey: { name: 'Id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST, // On-demand (guía)
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ---------------------------------------------------------------------
    // SNS + SQS (enrutamiento IN/OUT por filtro sobre el cuerpo del mensaje)
    // ---------------------------------------------------------------------
    const messagesTopic = new sns.Topic(this, 'MessagesTopic', {
      displayName: 'Chatbot messages topic (IN/OUT)',
    });

    // Cola de ingesta (langchain) -> request-handler. Guía: visibility 90 min,
    // retención 4 días, maxReceiveCount 3. Visibility >= timeout del request-handler (15 min).
    const incomingDlq = new sqs.Queue(this, 'IncomingDLQ', {
      retentionPeriod: cdk.Duration.days(14),
    });
    const incomingQueue = new sqs.Queue(this, 'IncomingQueue', {
      visibilityTimeout: cdk.Duration.minutes(90),
      retentionPeriod: cdk.Duration.days(4),
      deadLetterQueue: { maxReceiveCount: 3, queue: incomingDlq },
    });

    // Cola de salida -> outgoing-handler. Guía: visibility 1 min, retención 4 días,
    // maxReceiveCount 3.
    const outgoingDlq = new sqs.Queue(this, 'OutgoingDLQ', {
      retentionPeriod: cdk.Duration.days(14),
    });
    const outgoingQueue = new sqs.Queue(this, 'OutgoingQueue', {
      visibilityTimeout: cdk.Duration.minutes(1),
      retentionPeriod: cdk.Duration.days(4),
      deadLetterQueue: { maxReceiveCount: 3, queue: outgoingDlq },
    });

    // Raw message delivery DESACTIVADO: las Lambdas parsean json.loads(body)["Message"].
    // Filtro sobre el cuerpo (filterPolicyWithMessageBody) por el campo `direction`.
    messagesTopic.addSubscription(
      new subscriptions.SqsSubscription(incomingQueue, {
        rawMessageDelivery: false,
        // Guía: la cola de ingesta langchain filtra por modelInterface + direction.
        filterPolicyWithMessageBody: {
          modelInterface: sns.FilterOrPolicy.filter(
            sns.SubscriptionFilter.stringFilter({ allowlist: ['langchain'] }),
          ),
          direction: sns.FilterOrPolicy.filter(
            sns.SubscriptionFilter.stringFilter({ allowlist: ['IN'] }),
          ),
        },
      }),
    );
    messagesTopic.addSubscription(
      new subscriptions.SqsSubscription(outgoingQueue, {
        rawMessageDelivery: false,
        filterPolicyWithMessageBody: {
          direction: sns.FilterOrPolicy.filter(
            sns.SubscriptionFilter.stringFilter({ allowlist: ['OUT'] }),
          ),
        },
      }),
    );

    // ---------------------------------------------------------------------
    // Lambda layers (sin Docker)
    // ---------------------------------------------------------------------
    // Capa administrada de AWS Lambda Powertools (incluye pydantic, build Linux).
    // La versión cambia con el tiempo: sobreescribible vía contexto `powertoolsLayerVersion`.
    // Verificar la versión vigente:
    //   aws lambda list-layer-versions --layer-name AWSLambdaPowertoolsPythonV3-python312-x86_64 --region us-east-1
    const powertoolsLayerVersion =
      (this.node.tryGetContext('powertoolsLayerVersion') as string) ?? '21';
    const powertoolsLayer = lambda.LayerVersion.fromLayerVersionArn(
      this,
      'PowertoolsLayer',
      `arn:aws:lambda:${this.region}:017000801446:layer:AWSLambdaPowertoolsPythonV3-python312-x86_64:${powertoolsLayerVersion}`,
    );

    // Capa con boto3 actualizado (incluye el cliente `bedrock-agentcore`).
    // Generada con: pip install boto3 -t <ruta>/python
    //
    // La ruta es configurable vía contexto `boto3LayerPath`. Por defecto se usa
    // `infra/layers/boto3` (portable en Linux/Mac/CI). En Windows + OneDrive las
    // carpetas sincronizadas pueden quedar como placeholders "online-only" y romper
    // el fingerprint de CDK con EPERM/Access Denied; en ese caso genera la capa FUERA
    // de OneDrive y pásala con `-c boto3LayerPath=C:\\ruta\\fuera\\de\\onedrive\\boto3`.
    const boto3LayerPath =
      (this.node.tryGetContext('boto3LayerPath') as string) ??
      path.join(__dirname, '..', 'layers', 'boto3');
    const boto3Layer = new lambda.LayerVersion(this, 'Boto3Layer', {
      code: lambda.Code.fromAsset(boto3LayerPath, {
        // Excluir artefactos de compilación de Python: CDK no debe inspeccionarlos
        // (en Windows/OneDrive `__pycache__` puede romper el fingerprint con EPERM).
        exclude: ['**/__pycache__', '**/__pycache__/**', '**/*.pyc'],
      }),
      compatibleRuntimes: [lambda.Runtime.PYTHON_3_12],
      compatibleArchitectures: [lambda.Architecture.X86_64],
      description: 'boto3 actualizado para el cliente bedrock-agentcore',
    });

    const commonRuntimeProps = {
      runtime: lambda.Runtime.PYTHON_3_12,
      architecture: lambda.Architecture.X86_64,
      handler: 'index.handler',
      layers: [powertoolsLayer],
      environment: { LOG_LEVEL: 'INFO' },
    };

    // ---------------------------------------------------------------------
    // Lambdas
    // ---------------------------------------------------------------------
    // wss Connection Handler: $connect / $disconnect -> Connections table
    const connectionFn = new lambda.Function(this, 'WssConnectionHandler', {
      ...commonRuntimeProps,
      functionName: `${this.stackName}-wss-connection-handler`,
      code: lambda.Code.fromAsset(path.join(lambdasRoot, 'wss-connection-handler')),
      memorySize: 128, // guía
      timeout: cdk.Duration.seconds(10), // guía
      environment: {
        ...commonRuntimeProps.environment,
        POWERTOOLS_SERVICE_NAME: 'wss-connection-handler',
        CONNECTIONS_TABLE_NAME: connectionsTable.tableName,
      },
    });
    connectionsTable.grantReadWriteData(connectionFn);

    // wss Incoming Messages Handler: mensaje WS -> SNS (direction=IN)
    const incomingFn = new lambda.Function(this, 'WssIncomingMessageHandler', {
      ...commonRuntimeProps,
      functionName: `${this.stackName}-wss-incoming-message-handler`,
      code: lambda.Code.fromAsset(path.join(lambdasRoot, 'wss-incoming-message-handler')),
      memorySize: 256, // guía
      timeout: cdk.Duration.minutes(1), // guía
      environment: {
        ...commonRuntimeProps.environment,
        POWERTOOLS_SERVICE_NAME: 'wss-incoming-message-handler',
        MESSAGES_TOPIC_ARN: messagesTopic.topicArn,
      },
    });
    messagesTopic.grantPublish(incomingFn);

    // Request Handler: SQS-IN -> invoca AgentCore -> SNS (direction=OUT)
    const requestFn = new lambda.Function(this, 'RequestHandler', {
      ...commonRuntimeProps,
      functionName: `${this.stackName}-request-handler`,
      code: lambda.Code.fromAsset(path.join(lambdasRoot, 'request-handler')),
      layers: [powertoolsLayer, boto3Layer],
      timeout: cdk.Duration.minutes(15), // guía
      memorySize: 1024, // guía
      environment: {
        ...commonRuntimeProps.environment,
        POWERTOOLS_SERVICE_NAME: 'chatbot', // guía
        POWERTOOLS_DEV: 'true', // guía
        POWERTOOLS_LOGGER_LOG_EVENT: 'true', // guía
        MESSAGES_TOPIC_ARN: messagesTopic.topicArn,
        // Provisionadas para uso del handler/agente (guía). El código actual lee el
        // ARN del runtime desde el mensaje; estas tablas/índice se exponen por env.
        PROMPT_TABLE_NAME: promptsTable.tableName,
        SESSIONS_TABLE_NAME: sessionsTable.tableName,
        SESSIONS_BY_USER_ID_INDEX_NAME: 'byUserId',
        AGENTCORE_RUNTIME_VERSION:
          (this.node.tryGetContext('agentcoreRuntimeVersion') as string) ?? 'DEFAULT',
      },
    });
    messagesTopic.grantPublish(requestFn);
    sessionsTable.grantReadWriteData(requestFn);
    promptsTable.grantReadData(requestFn);
    requestFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['bedrock-agentcore:InvokeAgentRuntime'],
        resources: ['*'], // ARN del runtime llega en el mensaje; acotar cuando se conozca
      }),
    );
    requestFn.addEventSource(
      new SqsEventSource(incomingQueue, { batchSize: 5, reportBatchItemFailures: true }),
    );

    // wss Outgoing Messages Handler: SQS-OUT -> post_to_connection
    const outgoingFn = new lambda.Function(this, 'WssOutgoingMessageHandler', {
      ...commonRuntimeProps,
      functionName: `${this.stackName}-wss-outgoing-message-handler`,
      code: lambda.Code.fromAsset(path.join(lambdasRoot, 'wss-outgoing-message-handler')),
      memorySize: 256, // guía
      timeout: cdk.Duration.minutes(1), // guía
      environment: {
        ...commonRuntimeProps.environment,
        POWERTOOLS_SERVICE_NAME: 'wss-outgoing-message-handler',
        CONNECTIONS_TABLE_NAME: connectionsTable.tableName,
        // WEBSOCKET_API_ENDPOINT se añade abajo (depende del stage del API).
      },
    });
    connectionsTable.grantReadData(outgoingFn);
    outgoingFn.addEventSource(
      new SqsEventSource(outgoingQueue, { batchSize: 5, reportBatchItemFailures: true }),
    );

    // ---------------------------------------------------------------------
    // WebSocket API Gateway
    // ---------------------------------------------------------------------
    const wsApi = new apigwv2.WebSocketApi(this, 'ChatbotWebSocketApi', {
      apiName: `${this.stackName}-ws`,
      routeSelectionExpression: '$request.body.action', // guía
      connectRouteOptions: {
        integration: new WebSocketLambdaIntegration('ConnectIntegration', connectionFn),
      },
      disconnectRouteOptions: {
        integration: new WebSocketLambdaIntegration('DisconnectIntegration', connectionFn),
      },
      defaultRouteOptions: {
        integration: new WebSocketLambdaIntegration('DefaultIntegration', incomingFn),
      },
    });
    const wsStage = new apigwv2.WebSocketStage(this, 'SocketStage', {
      webSocketApi: wsApi,
      stageName: 'socket', // guía: wss://<API_HOST>/socket
      autoDeploy: true,
    });

    // El outgoing-handler NO es integración del API -> sin dependencia circular.
    // callbackUrl es el endpoint @connections (https://...) que espera apigatewaymanagementapi.
    outgoingFn.addEnvironment('WEBSOCKET_API_ENDPOINT', wsStage.callbackUrl);
    wsApi.grantManageConnections(outgoingFn);

    this.webSocketUrl = wsStage.url;

    // ---------------------------------------------------------------------
    // Outputs
    // ---------------------------------------------------------------------
    new cdk.CfnOutput(this, 'WebSocketURL', { value: wsStage.url });
    new cdk.CfnOutput(this, 'MessagesTopicArn', { value: messagesTopic.topicArn });
    new cdk.CfnOutput(this, 'ConnectionsTableName', { value: connectionsTable.tableName });
    new cdk.CfnOutput(this, 'SessionsTableName', { value: sessionsTable.tableName });
    // Exportado para stack-agentcore (consumido por el agente).
    new cdk.CfnOutput(this, 'PromptsTableName', {
      value: promptsTable.tableName,
      exportName: 'ChatbotPromptsTableName',
    });
  }
}
