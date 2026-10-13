import { Router } from "express";

// importamos las funciones o metodos desde el controlador
import {
  getValoresBCV,
  getHistoricoBCV,
} from "../controllers/tasas.controllers.js";

const router = Router();

// grupo de rutas que invocan las funciones en el controlador
router.get("/apitasasbcv/getValoresBCV", getValoresBCV);
router.get("/apitasasbcv/getHistoricoBCV", getHistoricoBCV);

// exporta las rutas
export default router;
