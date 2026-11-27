'use strict';

// Tiny Zod-like schema descriptors for the PoC.
//
// Real Zod objects can be used later. The boundary model only needs schemas as
// metadata, and index.js knows how to serialize actual Zod-like objects too.

function createSchema(kind, spec = {}) {
  const schema = { kind, ...spec };

  Object.defineProperties(schema, {
    optional: {
      enumerable: false,
      value() {
        return createSchema(kind, { ...spec, optional: true });
      }
    },
    nullable: {
      enumerable: false,
      value() {
        return createSchema(kind, { ...spec, nullable: true });
      }
    },
    array: {
      enumerable: false,
      value() {
        return createSchema('array', { items: createSchema(kind, spec) });
      }
    },
    describe: {
      enumerable: false,
      value(description) {
        return createSchema(kind, { ...spec, description: String(description || '') });
      }
    }
  });

  return Object.freeze(schema);
}

const z = {
  string() {
    return createSchema('string');
  },
  number() {
    return createSchema('number');
  },
  boolean() {
    return createSchema('boolean');
  },
  unknown() {
    return createSchema('unknown');
  },
  any() {
    return createSchema('any');
  },
  literal(value) {
    return createSchema('literal', { value });
  },
  enum(values = []) {
    return createSchema('enum', { values: Array.from(values) });
  },
  array(items = createSchema('unknown')) {
    return createSchema('array', { items });
  },
  object(shape = {}) {
    return createSchema('object', { shape });
  },
  record(values = createSchema('unknown')) {
    return createSchema('record', { values });
  },
  union(options = []) {
    return createSchema('union', { options: Array.from(options) });
  }
};

module.exports = {
  z,
  createSchema
};