import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { bedrock, s3vectors } from '@cdklabs/generative-ai-cdk-constructs';

/**
 * stack-workflow-documents
 *
 * Capa de ingesta de conocimiento (RAG):
 *   Documents Bucket (S3) -> Bedrock Knowledge Base -> S3 Vectors (vector store).
 *
 * Usa @cdklabs/generative-ai-cdk-constructs con S3 Vectors como almacén vectorial.
 * El stack-agentcore consume la Knowledge Base resultante (se exporta su id).
 */
export class WorkflowDocumentsStack extends cdk.Stack {
  public readonly knowledgeBaseId: string;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Bucket con los documentos fuente.
    const documentsBucket = new s3.Bucket(this, 'DocumentsBucket', {
      versioned: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // dev — endurecer en prod
      autoDeleteObjects: true,
    });

    // Almacén vectorial S3 Vectors: bucket + índice.
    // Nota: NO usamos autoDeleteObjects aquí porque su custom resource se empaqueta
    // vía Docker (no disponible). Al destruir el stack, vacía el vector bucket primero.
    const vectorBucket = new s3vectors.VectorBucket(this, 'VectorBucket', {
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // Embeddings: Amazon Titan Text Embeddings V2 (1024 dimensiones).
    const embeddingsModel = bedrock.BedrockFoundationModel.TITAN_EMBED_TEXT_V2_1024;

    const vectorIndex = new s3vectors.VectorIndex(this, 'VectorIndex', {
      vectorBucket,
      dimension: 1024, // debe coincidir con el modelo de embeddings
      distanceMetric: s3vectors.VectorIndexDistanceMetric.COSINE,
      dataType: s3vectors.VectorIndexDataType.FLOAT_32,
    });

    // Knowledge Base respaldada por S3 Vectors.
    const knowledgeBase = new bedrock.VectorKnowledgeBase(this, 'KnowledgeBase', {
      embeddingsModel,
      vectorStore: vectorIndex,
      instruction:
        'Base de conocimiento del chatbot. Úsala para responder con la documentación cargada.',
    });

    // Data source: bucket de documentos -> Knowledge Base.
    knowledgeBase.addS3DataSource({
      bucket: documentsBucket,
      dataSourceName: 'documents',
    });

    this.knowledgeBaseId = knowledgeBase.knowledgeBaseId;

    new cdk.CfnOutput(this, 'KnowledgeBaseId', {
      value: knowledgeBase.knowledgeBaseId,
      exportName: 'ChatbotKnowledgeBaseId',
    });
    new cdk.CfnOutput(this, 'DocumentsBucketName', { value: documentsBucket.bucketName });
    new cdk.CfnOutput(this, 'VectorBucketName', { value: vectorBucket.vectorBucketName });
  }
}
