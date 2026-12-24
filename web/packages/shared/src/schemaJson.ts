import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";
import * as SchemaTransformation from "effect/SchemaTransformation";

const decodeJsonString = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const parseLenientJsonGetter = SchemaGetter.transformEffect((input: string) => {
  const withoutBom = input.startsWith("\uFEFF") ? input.slice(1) : input;
  // Match comments together so URLs stay inside blocks; whitespace keeps adjacent tokens apart.
  let stripped = withoutBom.replace(
    /("(?:[^"\\]|\\.)*")|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    (match, stringLiteral: string | undefined) => (stringLiteral ? match : " "),
  );

  // A comma right after an opener trails nothing, so leave it for JSON.parse to reject.
  stripped = stripped.replace(
    /("(?:[^"\\]|\\.)*")|([[{]\s*,)|,(\s*[}\]])/g,
    (
      match,
      stringLiteral: string | undefined,
      leadingComma: string | undefined,
      bracket: string | undefined,
    ) => (stringLiteral || leadingComma ? match : (bracket ?? "")),
  );

  return decodeJsonString(stripped).pipe(Effect.mapError((error) => error.issue));
});

const fromLenientJsonString = new SchemaTransformation.Transformation(
  parseLenientJsonGetter,
  SchemaGetter.stringifyJson(),
);

export const fromLenientJson = <S extends Schema.Top>(schema: S) =>
  Schema.String.pipe(Schema.decodeTo(schema, fromLenientJsonString));

export const fromJsonStringPretty = <S extends Schema.Top>(schema: S) =>
  Schema.fromJsonString(schema, { space: 2 });
