import path from 'node:path';
import { parse } from '@babel/parser';

function getPropKeyName(key) {
  if (!key) return null;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'StringLiteral') return key.value;
  return null;
}

function astValueToSimple(node) {
  if (!node) return undefined;
  switch (node.type) {
    case 'StringLiteral':
      return node.value;
    case 'NumericLiteral':
      return node.value;
    case 'BooleanLiteral':
      return node.value;
    case 'NullLiteral':
      return null;
    case 'Identifier':
      return node.name;
    case 'MemberExpression': {
      const obj = astValueToSimple(node.object);
      const prop = node.computed ? astValueToSimple(node.property) : getPropKeyName(node.property);
      return obj && prop ? `${obj}.${prop}` : prop || obj;
    }
    case 'ArrayExpression':
      return node.elements.map((el) => astValueToSimple(el)).filter((v) => v !== undefined);
    case 'CallExpression':
      return astValueToSimple(node.callee) ? `${astValueToSimple(node.callee)}()` : 'fn()';
    case 'ObjectExpression':
      return '{...}';
    default:
      return undefined;
  }
}

function normalizeMongooseType(raw) {
  if (!raw) return 'Mixed';
  const s = String(raw);
  if (/ObjectId/i.test(s)) return 'ObjectId';
  if (/Mixed/i.test(s)) return 'Mixed';
  if (/Date\.now/i.test(s)) return 'Date';
  return s.replace(/^mongoose\.Schema\.Types\./, '').replace(/^Schema\.Types\./, '').replace(/^mongoose\./, '');
}

/**
 * Exact AST-based Mongoose schema parser.
 * Extracts:
 * - field name, type, required, unique, index, default, enum, ref, isArray, isEmbedded, lineNumber, nestedFields
 * - sub-schemas (embedded documents)
 * - explicit refs & arrays of refs (NEVER infers FK from field names alone!)
 * - explicit collection name option / 3rd arg of mongoose.model()
 * - unsupported dynamic patterns (refPath, Mixed, spreads)
 */
export function parseMongooseModelsAst(filePath, content) {
  const models = [];
  const relationships = [];
  const embeddedDocs = [];
  const unsupportedPatterns = [];

  let ast;
  try {
    ast = parse(content, {
      sourceType: 'unambiguous',
      plugins: ['typescript', 'jsx', 'decorators-legacy', 'classProperties'],
      errorRecovery: true,
    });
  } catch {
    return { models, relationships, embeddedDocs, unsupportedPatterns };
  }

  const schemaVars = new Map(); // varName -> { objNode, optionsNode, startLine, endLine }

  function parseFieldObject(objNode, ownerModelName, prefixPath = '', depth = 0) {
    const fields = [];
    if (!objNode || objNode.type !== 'ObjectExpression' || depth > 3) return fields;

    for (const prop of objNode.properties) {
      if (prop.type === 'SpreadElement') {
        unsupportedPatterns.push({
          modelName: ownerModelName,
          fieldName: prefixPath || '(root)',
          pattern: 'spread_property',
          lineNumber: prop.loc?.start?.line || null,
          reason: 'Object spread syntax inside schema cannot be statically expanded.',
        });
        continue;
      }
      if (prop.type !== 'ObjectProperty') continue;
      const fieldName = getPropKeyName(prop.key);
      if (!fieldName) continue;
      const fullPath = prefixPath ? `${prefixPath}.${fieldName}` : fieldName;
      const lineNumber = prop.loc?.start?.line || null;
      const val = prop.value;

      // Case 1: Shorthand type e.g. `name: String`, `createdAt: Date`
      if (val.type === 'Identifier' || val.type === 'MemberExpression') {
        const typeName = normalizeMongooseType(astValueToSimple(val));
        fields.push({
          name: fullPath,
          type: typeName,
          required: false,
          unique: false,
          default: undefined,
          enum: null,
          ref: null,
          isArray: false,
          isEmbedded: false,
          lineNumber,
        });
        if (typeName === 'Mixed') {
          unsupportedPatterns.push({
            modelName: ownerModelName,
            fieldName: fullPath,
            pattern: 'mixed_type',
            lineNumber,
            reason: 'Schema.Types.Mixed allows arbitrary untyped data.',
          });
        }
        continue;
      }

      // Case 2: Array field e.g. `[String]`, `[addressSchema]`, `[{ type: ObjectId, ref: 'Provider' }]`
      if (val.type === 'ArrayExpression') {
        const el = val.elements[0];
        if (!el) {
          fields.push({ name: fullPath, type: 'Array', isArray: true, isEmbedded: false, required: false, unique: false, lineNumber });
          continue;
        }

        if (el.type === 'Identifier' && schemaVars.has(el.name)) {
          const sub = schemaVars.get(el.name);
          const nestedFields = parseFieldObject(sub.objNode, ownerModelName, fullPath, depth + 1);
          fields.push({
            name: fullPath,
            type: `[${el.name}]`,
            isArray: true,
            isEmbedded: true,
            required: false,
            unique: false,
            lineNumber,
            nestedFields,
          });
          embeddedDocs.push({
            modelName: ownerModelName,
            fieldName: fullPath,
            schemaName: el.name,
            isArray: true,
            fieldCount: nestedFields.length,
            lineNumber,
          });
          continue;
        }

        if (el.type === 'Identifier' || el.type === 'MemberExpression') {
          const elemType = normalizeMongooseType(astValueToSimple(el));
          fields.push({
            name: fullPath,
            type: `[${elemType}]`,
            isArray: true,
            isEmbedded: false,
            required: false,
            unique: false,
            lineNumber,
          });
          continue;
        }

        if (el.type === 'ObjectExpression') {
          const meta = inspectFieldDefinitionObject(el, ownerModelName, fullPath, lineNumber, true, depth);
          fields.push(meta.field);
          if (meta.embeddedDoc) embeddedDocs.push(meta.embeddedDoc);
          continue;
        }
      }

      // Case 3: Sub-schema identifier reference e.g. `address: addressSchema`
      if (val.type === 'ObjectExpression') {
        const hasTypeKey = val.properties.some(
          (p) => p.type === 'ObjectProperty' && getPropKeyName(p.key) === 'type' && p.value.type !== 'ObjectExpression'
        );
        if (hasTypeKey) {
          const meta = inspectFieldDefinitionObject(val, ownerModelName, fullPath, lineNumber, false, depth);
          fields.push(meta.field);
          if (meta.embeddedDoc) embeddedDocs.push(meta.embeddedDoc);
        } else {
          // Nested embedded object e.g. `geoLocation: { lat: Number, lng: Number }`
          const nestedFields = parseFieldObject(val, ownerModelName, fullPath, depth + 1);
          fields.push({
            name: fullPath,
            type: 'Embedded',
            isArray: false,
            isEmbedded: true,
            required: false,
            unique: false,
            lineNumber,
            nestedFields,
          });
          embeddedDocs.push({
            modelName: ownerModelName,
            fieldName: fullPath,
            schemaName: null,
            isArray: false,
            fieldCount: nestedFields.length,
            lineNumber,
          });
        }
      }
    }

    return fields;
  }

  function inspectFieldDefinitionObject(el, ownerModelName, fullPath, lineNumber, isArray, depth) {
    let typeVal = 'Object';
    let required = false;
    let unique = false;
    let index = false;
    let defaultVal;
    let enumVals = null;
    let refTarget = null;
    let refPath = null;
    let isSchemaTypeDef = false;

    for (const p of el.properties) {
      if (p.type !== 'ObjectProperty') continue;
      const k = getPropKeyName(p.key);
      if (k === 'type') {
        isSchemaTypeDef = true;
        typeVal = normalizeMongooseType(astValueToSimple(p.value));
      } else if (k === 'required') {
        const rv = astValueToSimple(p.value);
        required = Array.isArray(rv) ? Boolean(rv[0]) : Boolean(rv);
      } else if (k === 'unique') {
        unique = Boolean(astValueToSimple(p.value));
      } else if (k === 'index') {
        index = Boolean(astValueToSimple(p.value));
      } else if (k === 'default') {
        defaultVal = astValueToSimple(p.value);
      } else if (k === 'enum') {
        const ev = astValueToSimple(p.value);
        if (Array.isArray(ev)) enumVals = ev;
      } else if (k === 'ref') {
        const rf = astValueToSimple(p.value);
        if (typeof rf === 'string') refTarget = rf;
      } else if (k === 'refPath') {
        const rp = astValueToSimple(p.value);
        if (typeof rp === 'string') refPath = rp;
      }
    }

    if (refPath) {
      unsupportedPatterns.push({
        modelName: ownerModelName,
        fieldName: fullPath,
        pattern: 'dynamic_refPath',
        lineNumber,
        reason: `Dynamic refPath '${refPath}' resolves target model at runtime.`,
      });
    }

    if (refTarget && ownerModelName) {
      relationships.push({
        sourceModelName: ownerModelName,
        targetModelName: refTarget,
        relationType: isArray ? 'array_ref' : 'ref',
        cardinality: isArray ? 'one-to-many' : 'many-to-one',
        direction: `${ownerModelName} -> ${refTarget}`,
        fieldName: fullPath,
        lineNumber,
        confidence: 'confirmed',
        isArray,
        filePath,
      });
    }

    if (!isSchemaTypeDef) {
      // Array of inline sub-documents (no `type:` property)
      const nestedFields = parseFieldObject(el, ownerModelName, fullPath, depth + 1);
      return {
        field: {
          name: fullPath,
          type: isArray ? '[Embedded]' : 'Embedded',
          isArray,
          isEmbedded: true,
          required: false,
          unique: false,
          lineNumber,
          nestedFields,
        },
        embeddedDoc: {
          modelName: ownerModelName,
          fieldName: fullPath,
          schemaName: null,
          isArray,
          fieldCount: nestedFields.length,
          lineNumber,
        },
      };
    }

    if (typeVal === 'Mixed') {
      unsupportedPatterns.push({
        modelName: ownerModelName,
        fieldName: fullPath,
        pattern: 'mixed_type',
        lineNumber,
        reason: 'Schema.Types.Mixed allows arbitrary untyped data.',
      });
    }

    return {
      field: {
        name: fullPath,
        type: isArray ? `[${typeVal}]` : typeVal,
        required,
        unique,
        index,
        default: defaultVal,
        enum: enumVals,
        ref: refTarget,
        refPath,
        isArray,
        isEmbedded: false,
        lineNumber,
      },
      embeddedDoc: null,
    };
  }

  function isNewMongooseSchema(node) {
    if (!node || node.type !== 'NewExpression') return false;
    const callee = node.callee;
    if (callee.type === 'Identifier' && callee.name === 'Schema') return true;
    if (callee.type === 'MemberExpression' && getPropKeyName(callee.property) === 'Schema') return true;
    return false;
  }

  function walkProgram(node, visitor) {
    if (!node || typeof node !== 'object') return;
    visitor(node);
    for (const key of Object.keys(node)) {
      if (key === 'loc' || key === 'start' || key === 'end') continue;
      const val = node[key];
      if (Array.isArray(val)) val.forEach((child) => walkProgram(child, visitor));
      else if (val && typeof val === 'object' && val.type) walkProgram(val, visitor);
    }
  }

  // Pass 1: Collect all `const fooSchema = new mongoose.Schema(def, opts)`
  walkProgram(ast.program, (node) => {
    if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && isNewMongooseSchema(node.init)) {
      schemaVars.set(node.id.name, {
        objNode: node.init.arguments[0] || null,
        optionsNode: node.init.arguments[1] || null,
        startLine: node.loc?.start?.line || 1,
        endLine: node.init.loc?.end?.line || 1,
      });
    }
  });

  // Pass 2: Find `mongoose.model('Name', schemaVar, 'optionalCollection')`
  walkProgram(ast.program, (node) => {
    if (
      node.type === 'CallExpression' &&
      node.callee?.type === 'MemberExpression' &&
      getPropKeyName(node.callee.property) === 'model' &&
      node.arguments.length >= 2 &&
      node.arguments[0]?.type === 'StringLiteral'
    ) {
      const modelName = node.arguments[0].value;
      const schemaArg = node.arguments[1];
      const collectionArg = node.arguments[2]?.type === 'StringLiteral' ? node.arguments[2].value : null;

      let schemaInfo = null;
      if (schemaArg.type === 'Identifier' && schemaVars.has(schemaArg.name)) {
        schemaInfo = schemaVars.get(schemaArg.name);
      } else if (isNewMongooseSchema(schemaArg)) {
        schemaInfo = {
          objNode: schemaArg.arguments[0] || null,
          optionsNode: schemaArg.arguments[1] || null,
          startLine: schemaArg.loc?.start?.line || 1,
          endLine: schemaArg.loc?.end?.line || 1,
        };
      }

      let explicitCollection = collectionArg;
      let timestamps = false;
      if (schemaInfo?.optionsNode?.type === 'ObjectExpression') {
        for (const p of schemaInfo.optionsNode.properties) {
          if (p.type !== 'ObjectProperty') continue;
          const k = getPropKeyName(p.key);
          if (k === 'collection' && !explicitCollection) {
            const cv = astValueToSimple(p.value);
            if (typeof cv === 'string') explicitCollection = cv;
          } else if (k === 'timestamps') {
            timestamps = Boolean(astValueToSimple(p.value));
          }
        }
      }

      const fields = schemaInfo ? parseFieldObject(schemaInfo.objNode, modelName) : [];
      if (timestamps) {
        fields.push({ name: 'createdAt', type: 'Date', required: false, unique: false, isEmbedded: false, isArray: false, lineNumber: schemaInfo.endLine, auto: true });
        fields.push({ name: 'updatedAt', type: 'Date', required: false, unique: false, isEmbedded: false, isArray: false, lineNumber: schemaInfo.endLine, auto: true });
      }

      models.push({
        filePath,
        name: modelName,
        tableName: explicitCollection || null,
        collectionVerified: Boolean(explicitCollection),
        ormType: 'mongoose',
        fields,
        timestamps,
        startLine: schemaInfo?.startLine || node.loc?.start?.line || 1,
        endLine: node.loc?.end?.line || schemaInfo?.endLine || 1,
      });
    }
  });

  return { models, relationships, embeddedDocs, unsupportedPatterns };
}

export function discoverDbModelsInFile(filePath, content) {
  const models = [];
  const relationships = [];
  const ext = path.extname(filePath).toLowerCase();
  const lines = content.split(/\r?\n/);

  // 1. Prisma Schema (.prisma)
  if (ext === '.prisma') {
    const modelRegex = /model\s+([a-zA-Z_]\w*)\s*\{([^}]*)\}/g;
    let match;
    while ((match = modelRegex.exec(content)) !== null) {
      const modelName = match[1];
      const body = match[2];
      const startLine = content.slice(0, match.index).split(/\r?\n/).length;
      const fields = [];
      const bodyLines = body.split(/\r?\n/);
      bodyLines.forEach((rawLine, idx) => {
        const line = rawLine.trim();
        if (!line || line.startsWith('//') || line.startsWith('@@')) return;
        const parts = line.split(/\s+/);
        if (parts.length >= 2) {
          const [fieldName, fieldType] = parts;
          fields.push({ name: fieldName, type: fieldType, raw: line });
          if (line.includes('@relation')) {
            const target = fieldType.replace(/[\[\]?]/g, '');
            relationships.push({
              sourceModelName: modelName,
              targetModelName: target,
              relationType: fieldType.includes('[]') ? 'hasMany' : 'belongsTo',
              fieldName,
              lineNumber: startLine + idx,
            });
          }
        }
      });

      models.push({
        filePath,
        name: modelName,
        tableName: modelName.toLowerCase(),
        ormType: 'prisma',
        fields,
        startLine,
        endLine: startLine + bodyLines.length,
      });
    }
    return { models, relationships };
  }

  // 2. SQL CREATE TABLE (.sql)
  if (ext === '.sql') {
    const tableRegex = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:["`]?\w+["`]?\.)?["`]?([a-zA-Z_]\w*)["`]?\s*\(([\s\S]*?)\);/gi;
    let match;
    while ((match = tableRegex.exec(content)) !== null) {
      const tableName = match[1];
      const body = match[2];
      const startLine = content.slice(0, match.index).split(/\r?\n/).length;
      const fields = [];
      const bodyLines = body.split(/\r?\n/);

      bodyLines.forEach((rawLine, idx) => {
        const line = rawLine.trim().replace(/,$/, '');
        if (!line || line.startsWith('--')) return;

        const fkMatch = line.match(/REFERENCES\s+(?:["`]?\w+["`]?\.)?["`]?([a-zA-Z_]\w*)["`]?\s*\(/i);
        const colMatch = line.match(/^["`]?([a-zA-Z_]\w*)["`]?\s+([A-Z0-9_()]+)/i);

        if (colMatch && !/^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|INDEX)$/i.test(colMatch[1])) {
          fields.push({ name: colMatch[1], type: colMatch[2], raw: line });
        }

        if (fkMatch) {
          relationships.push({
            sourceModelName: tableName,
            targetModelName: fkMatch[1],
            relationType: 'foreign_key',
            fieldName: colMatch?.[1] || null,
            lineNumber: startLine + idx,
          });
        }
      });

      models.push({
        filePath,
        name: tableName,
        tableName,
        ormType: 'sql',
        fields,
        startLine,
        endLine: startLine + bodyLines.length,
      });
    }
    return { models, relationships };
  }

  // 3. Mongoose Schemas (.js/.ts) — exact AST parsing
  if (/\.(js|ts|mjs|cjs)$/.test(ext) && /mongoose\.Schema|new\s+Schema/.test(content)) {
    const parsed = parseMongooseModelsAst(filePath, content);
    for (const m of parsed.models) {
      models.push({
        filePath: m.filePath,
        name: m.name,
        tableName: m.tableName || `${m.name.toLowerCase()}s`,
        collectionVerified: m.collectionVerified,
        ormType: 'mongoose',
        fields: m.fields,
        startLine: m.startLine,
        endLine: m.endLine,
      });
    }
    for (const r of parsed.relationships) {
      relationships.push(r);
    }
  }

  // 4. Sequelize Models (.js/.ts)
  if (/\.(js|ts|mjs|cjs)$/.test(ext) && /sequelize\.define\(/.test(content)) {
    for (const m of content.matchAll(/sequelize\.define\(\s*['"]([a-zA-Z_]\w*)['"]/g)) {
      const startLine = content.slice(0, m.index).split(/\r?\n/).length;
      models.push({
        filePath,
        name: m[1],
        tableName: m[1].toLowerCase() + 's',
        ormType: 'sequelize',
        fields: [],
        startLine,
        endLine: lines.length,
      });

      for (const rel of content.matchAll(/\.(hasMany|belongsTo|hasOne|belongsToMany)\(\s*(?:models\.)?([a-zA-Z_]\w*)/g)) {
        const lineNumber = content.slice(0, rel.index).split(/\r?\n/).length;
        relationships.push({
          sourceModelName: m[1],
          targetModelName: rel[2],
          relationType: rel[1],
          fieldName: null,
          lineNumber,
        });
      }
    }
  }

  // 5. Supabase JS Client (.from('table_name').select/insert/update/upsert/delete)
  if (/\.(js|ts|mjs|cjs|jsx|tsx)$/.test(ext) && /\.from\(\s*['"`][a-zA-Z_]\w*['"`]\s*\)/.test(content)) {
    const supabaseTables = new Map();
    for (const m of content.matchAll(/\.from\(\s*['"`]([a-zA-Z_]\w*)['"`]\s*\)/g)) {
      const tableName = m[1];
      const lineNumber = content.slice(0, m.index).split(/\r?\n/).length;
      if (!supabaseTables.has(tableName)) {
        supabaseTables.set(tableName, {
          filePath,
          name: tableName,
          tableName,
          ormType: 'supabase',
          fields: [],
          fieldSet: new Set(),
          startLine: lineNumber,
          endLine: lineNumber,
        });
      }
      const entry = supabaseTables.get(tableName);
      // Inspect nearby snippet for .select('col1, col2') and .eq('col', ...)
      const nearby = content.slice(m.index, m.index + 320);
      for (const sel of nearby.matchAll(/\.select\(\s*['"`]([^'"`]+)['"`]/g)) {
        for (const rawCol of sel[1].split(',')) {
          const col = rawCol.trim().split(/[\s(:!]/)[0].trim();
          if (/^[a-zA-Z_]\w*$/.test(col) && col !== '*' && !entry.fieldSet.has(col)) {
            entry.fieldSet.add(col);
            entry.fields.push({ name: col, type: 'column' });
          }
        }
      }
      for (const eq of nearby.matchAll(/\.(?:eq|neq|gt|gte|lt|lte|in|ilike|order)\(\s*['"`]([a-zA-Z_]\w*)['"`]/g)) {
        const col = eq[1];
        if (!entry.fieldSet.has(col)) {
          entry.fieldSet.add(col);
          entry.fields.push({ name: col, type: 'column' });
        }
        // Detect foreign-key-style relationships like user_id, playlist_id
        if (col.endsWith('_id') && col.length > 3) {
          const targetBase = col.slice(0, -3);
          relationships.push({
            sourceModelName: tableName,
            targetModelName: targetBase.endsWith('s') ? targetBase : `${targetBase}s`,
            relationType: 'inferred_fk',
            fieldName: col,
            lineNumber,
          });
        }
      }
    }

    for (const model of supabaseTables.values()) {
      delete model.fieldSet;
      models.push(model);
    }
  }

  // 6. Firebase Firestore collections (.collection('users'))
  if (/\.(js|ts|mjs|cjs|jsx|tsx)$/.test(ext) && /\.collection\(\s*['"`][a-zA-Z_]\w*['"`]\s*\)/.test(content)) {
    const seenCols = new Set();
    for (const m of content.matchAll(/\.collection\(\s*['"`]([a-zA-Z_]\w*)['"`]\s*\)/g)) {
      const colName = m[1];
      if (seenCols.has(colName)) continue;
      seenCols.add(colName);
      const lineNumber = content.slice(0, m.index).split(/\r?\n/).length;
      models.push({
        filePath,
        name: colName,
        tableName: colName,
        ormType: 'firestore',
        fields: [],
        startLine: lineNumber,
        endLine: lineNumber,
      });
    }
  }

  // 7. Inline SQL CREATE TABLE inside JS/TS files (pg / supabase migrations in code)
  if (/\.(js|ts|mjs|cjs)$/.test(ext) && /CREATE\s+TABLE/i.test(content)) {
    const inlineRegex = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:["`]?\w+["`]?\.)?["`]?([a-zA-Z_]\w*)["`]?\s*\(([\s\S]*?)\)/gi;
    let match;
    while ((match = inlineRegex.exec(content)) !== null) {
      const tableName = match[1];
      const body = match[2];
      const startLine = content.slice(0, match.index).split(/\r?\n/).length;
      const fields = [];
      for (const rawLine of body.split(/\r?\n/)) {
        const line = rawLine.trim().replace(/,$/, '');
        if (!line || line.startsWith('--')) continue;
        const fkMatch = line.match(/REFERENCES\s+(?:["`]?\w+["`]?\.)?["`]?([a-zA-Z_]\w*)["`]?\s*\(/i);
        const colMatch = line.match(/^["`]?([a-zA-Z_]\w*)["`]?\s+([A-Z0-9_()]+)/i);
        if (colMatch && !/^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|INDEX)$/i.test(colMatch[1])) {
          fields.push({ name: colMatch[1], type: colMatch[2] });
        }
        if (fkMatch) {
          relationships.push({
            sourceModelName: tableName,
            targetModelName: fkMatch[1],
            relationType: 'foreign_key',
            fieldName: colMatch?.[1] || null,
            lineNumber: startLine,
          });
        }
      }
      models.push({
        filePath,
        name: tableName,
        tableName,
        ormType: 'postgres',
        fields,
        startLine,
        endLine: startLine + body.split(/\r?\n/).length,
      });
    }
  }

  return { models, relationships };
}

export function deduplicateDbModels(rawModels) {
  const byKey = new Map();
  for (const m of rawModels) {
    const key = `${m.name.toLowerCase()}`;
    if (!byKey.has(key)) {
      byKey.set(key, {
        ...m,
        fields: [...(m.fields || [])],
        _fieldNames: new Set((m.fields || []).map((f) => f.name)),
      });
    } else {
      const existing = byKey.get(key);
      // Prefer richer schema definition (sql/prisma/postgres/mongoose over inferred supabase)
      const priority = { prisma: 5, sql: 5, postgres: 4, mongoose: 4, sequelize: 4, supabase: 2, firestore: 1 };
      if ((priority[m.ormType] || 0) > (priority[existing.ormType] || 0)) {
        existing.ormType = m.ormType;
        existing.filePath = m.filePath;
        existing.startLine = m.startLine;
        existing.endLine = m.endLine;
      }
      for (const f of m.fields || []) {
        if (!existing._fieldNames.has(f.name)) {
          existing._fieldNames.add(f.name);
          existing.fields.push(f);
        }
      }
    }
  }
  return [...byKey.values()].map(({ _fieldNames, ...rest }) => rest);
}

export function linkEndpointsToModels(savedEndpoints, savedModels, fileContentsById) {
  const links = [];
  const seen = new Set();

  for (const ep of savedEndpoints) {
    const content = fileContentsById.get(ep.file_id) || '';
    if (!content) continue;

    for (const model of savedModels) {
      const regex = new RegExp(`\\b${model.name}\\b`);
      if (!regex.test(content)) continue;

      const key = `${ep.id}:${model.id}`;
      if (seen.has(key)) continue;
      seen.add(key);

      let accessType = 'reference';
      if (/\.create\(|\.save\(|\.insert|\.update|\.findByIdAndUpdate|\.findOneAndUpdate|\.delete|\.destroy/i.test(content)) {
        accessType = 'write';
      } else if (/\.find|\.select|\.get|\.count/i.test(content)) {
        accessType = 'read';
      }

      links.push({
        endpoint_id: ep.id,
        model_id: model.id,
        access_type: accessType,
        confidence: ep.file_id === model.file_id ? 0.95 : 0.78,
      });
    }
  }

  return links;
}
