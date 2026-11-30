// =====================================================================
//  Conexión a Kafka (común a productores y consumidores)
// =====================================================================
// Cliente oficial de Confluent (basado en librdkafka) con API estilo KafkaJS.
// Cada servicio se autentica con SU usuario (SCRAM-SHA-512); lo que puede
// hacer lo deciden las ACLs de su KafkaUser.
const { KafkaJS } = require("@confluentinc/kafka-javascript");

const TOPIC_TRANSFERENCIAS = process.env.KAFKA_TOPIC || "transferencias.eventos";

function crearKafka(clientId) {
  return new KafkaJS.Kafka({
    kafkaJS: {
      clientId,
      brokers: (process.env.KAFKA_BOOTSTRAP || "localhost:9092").split(","),
      ssl: false,
      sasl: {
        mechanism: "scram-sha-512",
        username: process.env.KAFKA_USERNAME || "",
        password: process.env.KAFKA_PASSWORD || "",
      },
      logLevel: KafkaJS.logLevel.WARN,
    },
  });
}

module.exports = { crearKafka, TOPIC_TRANSFERENCIAS };
