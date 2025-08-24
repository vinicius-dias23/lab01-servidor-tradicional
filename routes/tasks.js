const express = require('express');
const { v4: uuidv4 } = require('uuid');
const Task = require('../models/Task');
const database = require('../database/database');
const { authMiddleware } = require('../middleware/auth');
const { validate } = require('../middleware/validation');
const winston = require('winston');
const rateLimit = require('express-rate-limit');

const router = express.Router();

// Todas as rotas requerem autenticação
router.use(authMiddleware);

// Logger estruturado
const logger = winston.createLogger({
    level: 'info',
    format: winston.format.json(),
    transports: [new winston.transports.Console()]
});

// Rate limiting por usuário
const userRateLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 100,
    keyGenerator: (req) => req.user?.id || req.ip,
    handler: (req, res) => {
        return res.status(429).json({ success: false, message: 'Limite de requisições excedido.' });
    }
});
router.use(userRateLimiter);

// Cache simples em memória
const tasksCache = {};

/**
 * @swagger
 * /tasks:
 *   get:
 *     summary: Lista tarefas do usuário autenticado com paginação e filtros avançados
 *     tags:
 *       - Tasks
 *     parameters:
 *       - in: query
 *         name: page
 *         schema:
 *           type: integer
 *         description: Página da listagem (default 1)
 *       - in: query
 *         name: limit
 *         schema:
 *           type: integer
 *         description: Quantidade por página (default 10)
 *       - in: query
 *         name: completed
 *         schema:
 *           type: boolean
 *         description: Filtrar por concluídas
 *       - in: query
 *         name: priority
 *         schema:
 *           type: string
 *         description: Filtrar por prioridade
 *       - in: query
 *         name: createdAt
 *         schema:
 *           type: string
 *           format: date
 *         description: Filtrar por data de criação (YYYY-MM-DD)
 *       - in: query
 *         name: category
 *         schema:
 *           type: string
 *         description: Filtrar por categoria
 *       - in: query
 *         name: tags
 *         schema:
 *           type: string
 *         description: Filtrar por tags separadas por vírgula
 *     responses:
 *       200:
 *         description: Lista de tarefas paginada
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 data:
 *                   type: array
 *                   items:
 *                     $ref: '#/components/schemas/Task'
 *                 page:
 *                   type: integer
 *                 limit:
 *                   type: integer
 *                 total:
 *                   type: integer
 */
// Listar tarefas com paginação, cache, logs, filtros avançados
router.get('/', async (req, res) => {
    try {
        const { completed, priority, page = 1, limit = 10, createdAt, category, tags } = req.query;
        const userId = req.user.id;

        // Log estruturado
        logger.info({
            userId,
            action: 'list_tasks',
            query: req.query,
            timestamp: new Date().toISOString()
        });

        // Cache key por usuário e query
        const cacheKey = `${userId}:${JSON.stringify(req.query)}`;
        if (tasksCache[cacheKey]) {
            return res.json(tasksCache[cacheKey]);
        }

        let sql = 'SELECT * FROM tasks WHERE userId = ?';
        const params = [userId];

        if (completed !== undefined) {
            sql += ' AND completed = ?';
            params.push(completed === 'true' ? 1 : 0);
        }
        if (priority) {
            sql += ' AND priority = ?';
            params.push(priority);
        }
        if (createdAt) {
            sql += ' AND DATE(createdAt) = DATE(?)';
            params.push(createdAt);
        }
        if (category) {
            sql += ' AND category = ?';
            params.push(category);
        }
        if (tags) {
            const tagList = tags.split(',').map(t => t.trim());
            tagList.forEach(tag => {
                sql += ' AND tags LIKE ?';
                params.push(`%${tag}%`);
            });
        }

        sql += ' ORDER BY createdAt DESC';

        // Paginação
        const offset = (parseInt(page) - 1) * parseInt(limit);
        sql += ' LIMIT ? OFFSET ?';
        params.push(parseInt(limit), offset);

        const rows = await database.all(sql, params);
        const tasks = rows.map(row => new Task({ ...row, completed: row.completed === 1 }));

        // Total de tarefas para paginação
        let countSql = 'SELECT COUNT(*) as total FROM tasks WHERE userId = ?';
        let countParams = [userId];
        if (completed !== undefined) {
            countSql += ' AND completed = ?';
            countParams.push(completed === 'true' ? 1 : 0);
        }
        if (priority) {
            countSql += ' AND priority = ?';
            countParams.push(priority);
        }
        if (createdAt) {
            countSql += ' AND DATE(createdAt) = DATE(?)';
            countParams.push(createdAt);
        }
        if (category) {
            countSql += ' AND category = ?';
            countParams.push(category);
        }
        if (tags) {
            const tagList = tags.split(',').map(t => t.trim());
            tagList.forEach(tag => {
                countSql += ' AND tags LIKE ?';
                countParams.push(`%${tag}%`);
            });
        }
        const totalRow = await database.get(countSql, countParams);

        const response = {
            success: true,
            data: tasks.map(task => task.toJSON()),
            page: parseInt(page),
            limit: parseInt(limit),
            total: totalRow.total
        };

        // Salva no cache (expira em 1 min)
        tasksCache[cacheKey] = response;
        setTimeout(() => { delete tasksCache[cacheKey]; }, 60000);

        res.json(response);
    } catch (error) {
        logger.error({ error: error.message, stack: error.stack });
        res.status(500).json({ success: false, message: 'Erro interno do servidor' });
    }
});

// Criar tarefa
router.post('/', validate('task'), async (req, res) => {
    try {
        const taskData = { 
            id: uuidv4(), 
            ...req.body, 
            userId: req.user.id 
        };
        
        const task = new Task(taskData);
        const validation = task.validate();
        
        if (!validation.isValid) {
            return res.status(400).json({
                success: false,
                message: 'Dados inválidos',
                errors: validation.errors
            });
        }

        await database.run(
            'INSERT INTO tasks (id, title, description, priority, userId) VALUES (?, ?, ?, ?, ?)',
            [task.id, task.title, task.description, task.priority, task.userId]
        );

        res.status(201).json({
            success: true,
            message: 'Tarefa criada com sucesso',
            data: task.toJSON()
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Erro interno do servidor' });
    }
});

// Buscar tarefa por ID
router.get('/:id', async (req, res) => {
    try {
        const row = await database.get(
            'SELECT * FROM tasks WHERE id = ? AND userId = ?',
            [req.params.id, req.user.id]
        );

        if (!row) {
            return res.status(404).json({
                success: false,
                message: 'Tarefa não encontrada'
            });
        }

        const task = new Task({...row, completed: row.completed === 1});
        res.json({
            success: true,
            data: task.toJSON()
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Erro interno do servidor' });
    }
});

// Atualizar tarefa
router.put('/:id', async (req, res) => {
    try {
        const { title, description, completed, priority } = req.body;
        
        const result = await database.run(
            'UPDATE tasks SET title = ?, description = ?, completed = ?, priority = ? WHERE id = ? AND userId = ?',
            [title, description, completed ? 1 : 0, priority, req.params.id, req.user.id]
        );

        if (result.changes === 0) {
            return res.status(404).json({
                success: false,
                message: 'Tarefa não encontrada'
            });
        }

        const updatedRow = await database.get(
            'SELECT * FROM tasks WHERE id = ? AND userId = ?',
            [req.params.id, req.user.id]
        );

        const task = new Task({...updatedRow, completed: updatedRow.completed === 1});
        
        res.json({
            success: true,
            message: 'Tarefa atualizada com sucesso',
            data: task.toJSON()
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Erro interno do servidor' });
    }
});

// Deletar tarefa
router.delete('/:id', async (req, res) => {
    try {
        const result = await database.run(
            'DELETE FROM tasks WHERE id = ? AND userId = ?',
            [req.params.id, req.user.id]
        );

        if (result.changes === 0) {
            return res.status(404).json({
                success: false,
                message: 'Tarefa não encontrada'
            });
        }

        res.json({
            success: true,
            message: 'Tarefa deletada com sucesso'
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Erro interno do servidor' });
    }
});

// Estatísticas
router.get('/stats/summary', async (req, res) => {
    try {
        const stats = await database.get(`
            SELECT 
                COUNT(*) as total,
                SUM(CASE WHEN completed = 1 THEN 1 ELSE 0 END) as completed,
                SUM(CASE WHEN completed = 0 THEN 1 ELSE 0 END) as pending
            FROM tasks WHERE userId = ?
        `, [req.user.id]);

        res.json({
            success: true,
            data: {
                ...stats,
                completionRate: stats.total > 0 ? ((stats.completed / stats.total) * 100).toFixed(2) : 0
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: 'Erro interno do servidor' });
    }
});

module.exports = router;