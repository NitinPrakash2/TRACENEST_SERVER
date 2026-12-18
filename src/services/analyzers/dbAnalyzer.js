import path from 'node:path';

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

  // 3. Mongoose Schemas (.js/.ts)
  if (/\.(js|ts|mjs|cjs)$/.test(ext) && /mongoose\.Schema|new\s+Schema/.test(content)) {
    const modelNames = [...content.matchAll(/mongoose\.model\(\s*['"]([a-zA-Z_]\w*)['"]/g)].map((m) => ({
      name: m[1],
      index: m.index,
    }));

    const refs = [...content.matchAll(/([a-zA-Z_]\w*)\s*:\s*\{[^}]*ref\s*:\s*['"]([a-zA-Z_]\w*)['"]/g)];
    const fields = [];
    for (const m of content.matchAll(/^\s*([a-zA-Z_]\w*)\s*:\s*(?:\{\s*type\s*:\s*([a-zA-Z0-9_.]+)|([A-Z][a-zA-Z0-9_.]*))/gm)) {
      if (!['type', 'default', 'required', 'unique', 'enum', 'ref', 'index'].includes(m[1])) {
        fields.push({ name: m[1], type: m[2] || m[3] || 'Mixed' });
      }
    }

    if (modelNames.length > 0) {
      for (const mn of modelNames) {
        const startLine = content.slice(0, mn.index).split(/\r?\n/).length;
        models.push({
          filePath,
          name: mn.name,
          tableName: mn.name.toLowerCase() + 's',
          ormType: 'mongoose',
          fields: fields.slice(0, 40),
          startLine,
          endLine: lines.length,
        });

        for (const r of refs) {
          const lineNumber = content.slice(0, r.index).split(/\r?\n/).length;
          relationships.push({
            sourceModelName: mn.name,
            targetModelName: r[2],
            relationType: 'ref',
            fieldName: r[1],
            lineNumber,
          });
        }
      }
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

  return { models, relationships };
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
